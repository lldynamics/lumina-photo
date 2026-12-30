import CryptoKit
import Foundation
import Photos
import XCTest
@testable import LuminaCore

final class VaultRegressionTests: XCTestCase {
    func testQuickImportKeepsTheChosenVersionAndOnlyTheStillForLivePhotos() {
        let live: [PHAssetResourceType] = [.pairedVideo, .fullSizePairedVideo, .adjustmentData, .fullSizePhoto, .photo]
        XCTAssertEqual(VaultImportVersion.original.resourceIndex(movie: false, types: live), 4)
        XCTAssertEqual(VaultImportVersion.rendered.resourceIndex(movie: false, types: live), 3)
        XCTAssertNil(VaultImportVersion.rendered.resourceIndex(movie: false, types: [.photo, .adjustmentData]))
        XCTAssertNil(VaultImportVersion.rendered.resourceIndex(movie: false, types: [.photo, .adjustmentBasePhoto]))
        XCTAssertNil(VaultImportVersion.original.resourceIndex(movie: false, types: [.pairedVideo, .fullSizePhoto]))
        XCTAssertEqual(VaultImportVersion.rendered.resourceIndex(movie: false, types: [.photo, .pairedVideo]), 0)
        XCTAssertEqual(VaultImportVersion.rendered.resourceIndex(movie: true, types: [.video, .fullSizeVideo]), 1)
        XCTAssertNil(VaultImportVersion.rendered.resourceIndex(movie: true, types: [.video, .adjustmentData]))
    }

    func testRetryAfterPartialImportKeepsExactlyOneFilePerSelection() throws {
        let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: dir) }
        let key = SymmetricKey(size: .bits256)
        let album = try VaultAlbum.create("Retry", in: dir, key: key)
        let selection = ["a", "b", "c"].map { id in
            GalleryItem(local: LocalPhoto(id: id, date: .distantPast, modified: 1, video: false,
                                          live: id == "b", duration: 0, favorite: false))
        }
        var batch = VaultImportBatch(selection + [selection[1]])
        XCTAssertEqual(batch.count, 3)
        XCTAssertTrue(batch.hasLocal)
        XCTAssertEqual(batch.liveCount, 1)
        func importNext() throws {
            let item = try XCTUnwrap(batch.next)
            let file = dir.appending(path: item.id)
            try VaultArchive.add(file: file, movie: false, to: album, key: key)
            batch.didStore(item)
        }
        try Data([1]).write(to: dir.appending(path: selection[0].id))
        try importNext()
        XCTAssertThrowsError(try importNext())
        XCTAssertEqual(batch.completed, 1)
        XCTAssertEqual(batch.remaining, 2)
        XCTAssertEqual(batch.next?.id, selection[1].id)
        XCTAssertEqual(try album.files().count, 1)
        try Data([2]).write(to: dir.appending(path: selection[1].id))
        try Data([3]).write(to: dir.appending(path: selection[2].id))
        try importNext()
        try importNext()
        XCTAssertNil(batch.next)
        XCTAssertEqual(batch.remaining, 0)
        let files = try album.files()
        XCTAssertEqual(files.count, 3)
        XCTAssertEqual(try Set(files.map { try VaultArchive.image($0, key: key) }), [Data([1]), Data([2]), Data([3])])
    }

    func testNASAndVaultRequestsResumeAtCurrentOffsetAndClampOnlyAtEOF() {
        func remaining(_ start: Int64, _ position: Int64, _ length: Int, _ toEnd: Bool = false) -> Range<Int64>? {
            PlaybackByteRange.remaining(total: 40_000_000, requestedOffset: start, currentOffset: position,
                                        requestedLength: length, toEnd: toEnd)
        }
        XCTAssertEqual(remaining(13, 13, 1, true), 13..<40_000_000)
        XCTAssertEqual(remaining(13, 1234, 0, true), 1234..<40_000_000)
        XCTAssertEqual(remaining(13, 0, Int.max), 13..<40_000_000)
        XCTAssertEqual(remaining(13, 17, 8), 17..<21)
        XCTAssertEqual(remaining(40_000_000, 40_000_000, Int.max, true), 40_000_000..<40_000_000)
        XCTAssertNil(remaining(-1, 0, 1))
        XCTAssertNil(remaining(14, 18, 3))
        XCTAssertNil(remaining(0, 0, -1))
        XCTAssertNil(remaining(40_000_001, 0, 1, true))
        XCTAssertEqual(PlaybackByteRange.remaining(total: .max, requestedOffset: .max - 1,
                                                  currentOffset: 0, requestedLength: .max, toEnd: false),
                       (Int64.max - 1)..<Int64.max)
    }

    func testVaultLargeRequestThroughEOFWithSeekCancellationAndLateFailure() throws {
        let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: dir) }
        let key = SymmetricKey(size: .bits256)
        let album = try VaultAlbum.create("Streaming", in: dir, key: key)
        var payload = Data()
        for byte in 0..<17 {
            payload.append(Data(repeating: UInt8(byte), count: VaultArchive.chunk))
        }
        payload.append(Data(repeating: 101, count: 317))
        let source = dir.appending(path: "sample.mov")
        try payload.write(to: source)
        try VaultArchive.add(file: source, movie: true, to: album, key: key)
        let clip = try XCTUnwrap(try album.files().first)
        let reader = try VaultArchive.VideoReader(file: clip, key: key)
        var position = VaultArchive.chunk - 7
        try reader.stream(requestedOffset: 125, currentOffset: Int64(position), requestedLength: 0,
                          toEnd: true, cancelled: { false }) { bytes in
            XCTAssertLessThanOrEqual(bytes.count, 256 * 1024)
            let end = position + bytes.count
            XCTAssertEqual(bytes, payload.subdata(in: position..<end))
            position = end
        }
        XCTAssertEqual(position, payload.count)
        var deliveries = 0
        XCTAssertThrowsError(try reader.stream(requestedOffset: 0, currentOffset: 0, requestedLength: .max,
                                              toEnd: true, cancelled: { deliveries == 1 }) { _ in deliveries += 1 }) {
            XCTAssertTrue($0 is CancellationError)
        }
        XCTAssertEqual(deliveries, 1)
        let start = Int64(9 * VaultArchive.chunk - 7)
        var seek = Data()
        try reader.stream(requestedOffset: start, currentOffset: start + 2,
                          requestedLength: 13, toEnd: false, cancelled: { false }) { seek.append($0) }
        XCTAssertEqual(seek, payload.subdata(in: (Int(start) + 2)..<(Int(start) + 13)))
        reader.close()

        // Leave the header, initial frame and authenticated EOF intact. A later
        // frame must fail without handing any of that frame to the player.
        var damaged = try Data(contentsOf: clip)
        damaged[12 * VaultArchive.chunk + 4096] ^= 1
        try damaged.write(to: clip)
        let lateFailure = try VaultArchive.VideoReader(file: clip, key: key)
        defer { lateFailure.close() }
        var delivered = 0
        XCTAssertThrowsError(try lateFailure.stream(requestedOffset: 0, currentOffset: 0, requestedLength: .max,
                                                   toEnd: true, cancelled: { false }) { delivered += $0.count }) {
            XCTAssertEqual($0 as? VaultFailure, .format)
        }
        XCTAssertEqual(delivered, 12 * VaultArchive.chunk)
    }
}
