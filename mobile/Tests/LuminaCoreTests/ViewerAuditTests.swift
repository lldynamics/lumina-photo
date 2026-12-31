import CryptoKit
import Foundation
import XCTest
@testable import LuminaCore

final class ViewerAuditTests: XCTestCase {
    func testEditorResumesOrdinaryConnectionWithoutRevivingInFlightRequests() throws {
        let session = GallerySession(origin: try XCTUnwrap(URL(string: "https://example.invalid")),
            displayName: "Gallery", cookie: "test=1", proof: "test", expires: .distantFuture, scope: UUID())
        var current = GalleryAPI(session: session)
        let lock = UUID()
        let editor = GalleryEditorAccess(api: current, relockID: lock)
        let first = try XCTUnwrap(editor.forNewAction(current, relockID: lock))
        current.rotateUnlock(nil)
        XCTAssertFalse(first.matchesAccess(current))
        let resumed = try XCTUnwrap(editor.forNewAction(current, relockID: lock))
        XCTAssertTrue(resumed.matchesAccess(current))
        current.rotateUnlock(nil)
        XCTAssertFalse(resumed.matchesAccess(current))
        XCTAssertNotNil(editor.forNewAction(current, relockID: lock))
        XCTAssertNil(editor.forNewAction(current, relockID: UUID()))
        XCTAssertNil(editor.forNewAction(nil, relockID: lock))
        XCTAssertNil(editor.forNewAction(GalleryAPI(session: session), relockID: lock))
        XCTAssertNil(editor.forNewAction(current.replacingSession(session.locked), relockID: lock))
        var changed = session
        changed.role = "viewer"
        XCTAssertNil(editor.forNewAction(current.replacingSession(changed), relockID: lock))

        current.rotateUnlock("folder=temporary")
        XCTAssertNil(editor.forNewAction(current, relockID: lock))
        let privateEditor = GalleryEditorAccess(api: current, relockID: lock)
        XCTAssertNotNil(privateEditor.forNewAction(current, relockID: lock))
        current.rotateUnlock("folder=temporary")
        XCTAssertNil(privateEditor.forNewAction(current, relockID: lock))
        current.rotateUnlock(nil)
        XCTAssertNil(privateEditor.forNewAction(current, relockID: lock))
        XCTAssertNil(editor.forNewAction(current, relockID: UUID()))
    }

    func testVODRewriterRejectsAdditionalResourceDirectives() throws {
        let body = """
        #EXTM3U
        #EXT-X-VERSION:3
        #EXT-X-MEDIA-SEQUENCE:0
        #EXT-X-TARGETDURATION:4
        #EXT-X-PLAYLIST-TYPE:VOD
        #EXTINF:3.250,
        seg-00001.ts?quality=720
        #EXT-X-ENDLIST
        """
        for relative in [false, true] {
            let result = try HLSPlaylistRewriter.rewritePlaylist(body, photoID: 1, quality: .hd, relativeSegments: relative)
            XCTAssertTrue(String(decoding: result, as: UTF8.self).contains("seg-00001.ts?quality=720"))
            for line in ["#EXT-X-MAP:URI=\"init.mp4\"", "#EXT-X-KEY:METHOD=AES-128,URI=\"key\"",
                         "#EXT-X-MEDIA:URI=\"extra.m3u8\"", "#EXTINF:4.0,URI=\"extra\""] {
                let playlist = body.replacingOccurrences(of: "#EXT-X-VERSION:3", with: line)
                XCTAssertThrowsError(try HLSPlaylistRewriter.rewritePlaylist(
                    playlist, photoID: 1, quality: .hd, relativeSegments: relative
                ))
            }
        }
    }

    func testCancelledProxyNeverPublishesListener() async throws {
        let session = GallerySession(origin: try XCTUnwrap(URL(string: "https://example.invalid")),
            displayName: "Gallery", cookie: "test=1", proof: "test", expires: .distantFuture, scope: UUID())
        let movie = RemotePhoto(id: 1, filename: "one.mp4", mediaType: "video", takenAtTs: 0, fileSize: 10,
            mtimeMs: 1, hasLivePhoto: false, isFavorite: false, durationMs: 10, locationName: nil,
            contentKey: nil, isMissing: false)
        let proxy = HLSLocalProxy(api: GalleryAPI(session: session), photo: movie, quality: .hd)
        defer { proxy.stop() }
        let start = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await proxy.start()
        }
        do {
            _ = try await start.value
            XCTFail("A cancelled start returned a playback URL")
        } catch is CancellationError {}
        XCTAssertFalse(proxy.isHealthy)
        XCTAssertFalse(proxy.needsRestart)
    }

    func testLegacySealedMovieRoundTripAndStagingCleanup() throws {
        let root = FileManager.default.temporaryDirectory.appending(path: "viewer-\(UUID().uuidString)")
        let key = SymmetricKey(size: .bits256)
        let source = root.appending(path: "vault")
        let album = try VaultAlbum.create("Test", in: source, key: key)
        defer { try? FileManager.default.removeItem(at: root) }
        let movie = Data([0, 0, 0, 20]) + Data("ftypmp42".utf8) + Data(repeating: 42, count: 32)
        let image = Data([0, 0, 0, 20]) + Data("ftypheic".utf8) + Data(repeating: 23, count: 32)
        for (name, bytes) in [("old1", movie), ("old2", image)] {
            let sealed = try XCTUnwrap(try AES.GCM.seal(bytes, using: key).combined)
            try sealed.write(to: album.folder.appending(path: name + ".sealed"))
        }
        let partial = album.folder.appending(path: ".partial-\(UUID().uuidString)")
        let partialDir = source.appending(path: ".import-\(UUID().uuidString)")
        let unrelated = album.folder.appending(path: ".partial-note")
        try Data().write(to: partial)
        try Data().write(to: unrelated)
        try FileManager.default.createDirectory(at: partialDir, withIntermediateDirectories: false)
        _ = try VaultAlbum.catalog(in: source, key: key)
        XCTAssertFalse(FileManager.default.fileExists(atPath: partial.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: partialDir.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: unrelated.path))

        let archive = root.appending(path: "test.lumina")
        let code = VaultArchive.recoveryCode()
        try VaultArchive.export(album, key: key, code: code, to: archive)
        let audit = try VaultArchive.verify(archive, code: code)
        XCTAssertEqual(audit.movies, 1)
        XCTAssertEqual(audit.photos, 1)
        let restored = try VaultArchive.restore(archive, code: code, into: root.appending(path: "restored"), key: key)
        let clip = try XCTUnwrap(try restored.files().first { $0.pathExtension == "clip" })
        let reader = try VaultArchive.VideoReader(file: clip, key: key)
        XCTAssertEqual(try reader.read(offset: 0, length: movie.count), movie)
        reader.close()
        XCTAssertThrowsError(try reader.read(offset: 0, length: 1))
    }

    func testTransformCarriesExpectedScanRevision() throws {
        let payload = ServerTransformPayload(rotate: 90, flipH: false, flipV: true, crop: nil,
                                             saveMode: "replace", expectedSourceVersion: "scan-a")
        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(payload)) as? [String: Any]
        XCTAssertEqual(json?["expectedSourceVersion"] as? String, "scan-a")
    }
}
