@preconcurrency import AVFoundation
import CoreVideo
import CryptoKit
import Foundation
import XCTest
@testable import LuminaCore

final class LuminaCoreTests: XCTestCase {
    func testNewSharePasscodeBoundaries() {
        XCTAssertNil(CreateSharePayload.passcodeError(""))
        XCTAssertNotNil(CreateSharePayload.passcodeError("         "))
        XCTAssertNotNil(CreateSharePayload.passcodeError(" 1234567 "))
        XCTAssertNotNil(CreateSharePayload.passcodeError("\u{feff}1234567"))
        XCTAssertNil(CreateSharePayload.passcodeError("\u{0085}1234567"))
        XCTAssertEqual(CreateSharePayload.normalizedPasscode("\u{feff} 12345678\u{3000}"), "12345678")
        XCTAssertEqual(CreateSharePayload.normalizedPasscode("\u{0085}1234567"), "\u{0085}1234567")
        XCTAssertNotNil(CreateSharePayload.passcodeError(String(repeating: "🌙", count: 7)))
        XCTAssertNil(CreateSharePayload.passcodeError(" 12345678 "))
        XCTAssertNil(CreateSharePayload.passcodeError(String(repeating: "🌙", count: 128)))
        XCTAssertNotNil(CreateSharePayload.passcodeError(String(repeating: "🌙", count: 129)))
    }

    // MARK: - #3 Private Vault Streaming In-Memory Decryption

    func testVaultStreamingVideoReaderRandomAccessAndTamperRejection() throws {
        let dir = FileManager.default.temporaryDirectory
            .appending(path: "lumina-core-vault-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let key = SymmetricKey(size: .bits256)
        let album = try VaultAlbum.create("测试私密", in: dir, key: key)

        // Build > 2.2 MiB synthetic QuickTime video payload spanning 3 encrypted 1 MiB frames.
        var payload = Data([0, 0, 0, 20]) + Data("ftypqt  ".utf8)
        payload.append(contentsOf: (0..<(VaultArchive.chunk * 2 + 190_000)).map { UInt8(($0 &* 37) & 0xFF) })
        let rawMovie = dir.appending(path: "source.mov")
        try payload.write(to: rawMovie)

        try VaultArchive.add(file: rawMovie, movie: true, to: album, key: key)
        let clipURL = try XCTUnwrap(try album.files().first { $0.pathExtension == "clip" })

        let reader = try VaultArchive.VideoReader(file: clipURL, key: key)
        XCTAssertEqual(reader.contentLength, Int64(payload.count))
        XCTAssertEqual(reader.contentType, "com.apple.quicktime-movie")

        // Cross-chunk boundary seek (end of chunk 0 into chunk 1)
        let boundary = Int64(VaultArchive.chunk - 256)
        let crossChunk = try reader.read(offset: boundary, length: 1024)
        XCTAssertEqual(crossChunk, payload.subdata(in: Int(boundary)..<(Int(boundary) + 1024)))

        // Jump directly to chunk 2 tail
        let tailStart = Int64(payload.count - 500)
        let tail = try reader.read(offset: tailStart, length: 2048)
        XCTAssertEqual(tail, payload.subdata(in: Int(tailStart)..<payload.count))

        // Close wipes buffers and blocks subsequent reads
        reader.close()
        XCTAssertThrowsError(try reader.read(offset: 0, length: 16))

        // Wrong key rejected immediately on open
        XCTAssertThrowsError(try VaultArchive.VideoReader(file: clipURL, key: SymmetricKey(size: .bits256)))

        // Tampered middle chunk rejected when read
        var mutated = try Data(contentsOf: clipURL)
        mutated[VaultArchive.chunk + 1024] ^= 0x55
        let tamperedURL = dir.appending(path: "tampered.clip")
        try mutated.write(to: tamperedURL)
        let tamperedReader = try VaultArchive.VideoReader(file: tamperedURL, key: key)
        XCTAssertThrowsError(try tamperedReader.read(offset: Int64(VaultArchive.chunk + 100), length: 128))
        tamperedReader.close()
    }

    func testVaultStreamingReaderLegacySealedMP4() throws {
        let dir = FileManager.default.temporaryDirectory
            .appending(path: "lumina-core-sealed-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let key = SymmetricKey(size: .bits256)
        let mp4 = Data([0, 0, 0, 20]) + Data("ftypmp42".utf8) + Data(repeating: 0x3C, count: 8192)
        let sealedURL = dir.appending(path: "legacy.sealed")
        let combined = try XCTUnwrap(try AES.GCM.seal(mp4, using: key).combined)
        try combined.write(to: sealedURL)

        let reader = try VaultArchive.VideoReader(file: sealedURL, key: key)
        defer { reader.close() }
        XCTAssertEqual(reader.contentLength, Int64(mp4.count))
        XCTAssertEqual(reader.contentType, "public.mpeg-4")
        XCTAssertEqual(try reader.read(offset: 4, length: 8), Data("ftypmp42".utf8))
    }

    private final class InMemoryVaultResourceLoader: NSObject, AVAssetResourceLoaderDelegate, @unchecked Sendable {
        let reader: VaultArchive.VideoReader
        let queue = DispatchQueue(label: "Lumina.test.vault.av")

        init(reader: VaultArchive.VideoReader) { self.reader = reader }

        func makeAsset() -> AVURLAsset {
            let ext = reader.contentType == "public.mpeg-4" ? "mp4" : "mov"
            let asset = AVURLAsset(url: URL(string: "lumina-vault://clip/\(UUID().uuidString).\(ext)")!)
            asset.resourceLoader.setDelegate(self, queue: queue)
            return asset
        }

        func resourceLoader(
            _ resourceLoader: AVAssetResourceLoader,
            shouldWaitForLoadingOfRequestedResource request: AVAssetResourceLoadingRequest
        ) -> Bool {
            guard request.request.url?.scheme == "lumina-vault" else { return false }
            if let info = request.contentInformationRequest {
                info.contentType = reader.contentType
                info.contentLength = reader.contentLength
                info.isByteRangeAccessSupported = true
            }
            if let dataReq = request.dataRequest {
                do {
                    let start = max(dataReq.requestedOffset, dataReq.currentOffset)
                    let total = reader.contentLength
                    let count = dataReq.requestsAllDataToEndOfResource
                        ? Int(min(total - start, 4 * 1024 * 1024))
                        : Int(min(total - start, Int64(dataReq.requestedLength)))
                    if count > 0 {
                        let bytes = try reader.read(offset: start, length: count)
                        dataReq.respond(with: bytes)
                    }
                    request.finishLoading()
                } catch {
                    request.finishLoading(with: error)
                }
            } else {
                request.finishLoading()
            }
            return true
        }
    }

    func testVaultStreamingEndToEndAVFoundationDecodeWithoutDiskPlaintext() async throws {
        let dir = FileManager.default.temporaryDirectory
            .appending(path: "lumina-vault-e2e-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        // 1. Synthesize a real playable 2-second H.264 MP4 movie via AVAssetWriter
        let rawMovie = dir.appending(path: "input.mp4")
        let writer = try AVAssetWriter(outputURL: rawMovie, fileType: .mp4)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: 160,
            AVVideoHeightKey: 120,
        ])
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(
            assetWriterInput: input,
            sourcePixelBufferAttributes: [
                kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
                kCVPixelBufferWidthKey as String: 160,
                kCVPixelBufferHeightKey as String: 120,
            ]
        )
        writer.add(input)
        XCTAssertTrue(writer.startWriting())
        writer.startSession(atSourceTime: .zero)
        for frameIndex in 0..<20 {
            while !input.isReadyForMoreMediaData {
                try await Task.sleep(for: .milliseconds(5))
            }
            var pb: CVPixelBuffer?
            CVPixelBufferCreate(nil, 160, 120, kCVPixelFormatType_32BGRA, nil, &pb)
            let buffer = try XCTUnwrap(pb)
            CVPixelBufferLockBaseAddress(buffer, [])
            if let base = CVPixelBufferGetBaseAddress(buffer) {
                memset(base, Int32((frameIndex * 11 + 40) & 0xFF), CVPixelBufferGetDataSize(buffer))
            }
            CVPixelBufferUnlockBaseAddress(buffer, [])
            XCTAssertTrue(adaptor.append(buffer, withPresentationTime: CMTime(value: Int64(frameIndex), timescale: 10)))
        }
        input.markAsFinished()
        await writer.finishWriting()
        XCTAssertEqual(writer.status, .completed)

        // 2. Encrypt into Private Vault `.clip` and remove plaintext source completely
        let key = SymmetricKey(size: .bits256)
        let album = try VaultAlbum.create("端到端视频测试", in: dir, key: key)
        try VaultArchive.add(file: rawMovie, movie: true, to: album, key: key)
        try FileManager.default.removeItem(at: rawMovie)
        let clipURL = try XCTUnwrap(try album.files().first { $0.pathExtension == "clip" })

        // 3. Stream-decrypt directly in RAM into AVFoundation and decode a real frame at t = 1.0s
        let reader = try VaultArchive.VideoReader(file: clipURL, key: key)
        defer { reader.close() }
        let loader = InMemoryVaultResourceLoader(reader: reader)
        let asset = loader.makeAsset()
        let duration = try await asset.load(.duration).seconds
        XCTAssertGreaterThanOrEqual(duration, 1.8)
        let tracks = try await asset.loadTracks(withMediaType: .video)
        XCTAssertEqual(tracks.count, 1)

        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        let result = try await generator.image(at: CMTime(seconds: 1.0, preferredTimescale: 600))
        XCTAssertEqual(result.image.width, 160)
        XCTAssertEqual(result.image.height, 120)

        // 4. Confirm no plaintext .mp4 / .mov exists anywhere inside the test directory
        let remaining = try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)
        XCTAssertFalse(remaining.contains { ["mp4", "mov"].contains($0.pathExtension) })
    }

    // MARK: - #1 LAN / WAN Dual-Endpoint Smart Failover

    func testGalleryDualOriginFailoverAndCanonicalScopePreservation() async throws {
        let wan = URL(string: "https://photos.example.com")!
        let lan = URL(string: "https://192.168.10.20:8443")!
        let account = NASAccount(id: 1, username: "admin", displayName: "Admin", role: "admin", allowedLibraryIds: nil)
        let base = GallerySession(
            origin: wan,
            displayName: "Admin",
            cookie: "lumina_admin_session=tok1",
            proof: "proof1",
            expires: Date().addingTimeInterval(3600),
            scope: UUID(),
            username: "admin",
            role: "admin",
            account: account
        )

        var profiles = NASProfiles(sessions: [base], selected: base.scope)
        let primary = NASAccess(authenticated: true, currentUser: account, trustedGalleryOrigins: [lan.absoluteString])
        let updated = try profiles.updateAlternateOrigin(lan, for: base.scope, approvedBy: primary)
        XCTAssertEqual(updated.scope, base.scope)
        XCTAssertEqual(updated.origin, wan)
        XCTAssertEqual(updated.preferredOrigins, [lan, wan])

        // LAN wins when reachable; WAN selected when LAN unreachable
        let lanPick = await GalleryAPI.pickPreferredOrigin(candidates: updated.preferredOrigins) { $0 == lan }
        XCTAssertEqual(lanPick, lan)
        let wanPick = await GalleryAPI.pickPreferredOrigin(candidates: updated.preferredOrigins) { $0 == wan }
        XCTAssertEqual(wanPick, wan)

        // Active origin routes HTTP requests to LAN while preserving canonical primary origin and scope
        let active = try XCTUnwrap(profiles.setActiveOrigin(lan, for: base.scope))
        XCTAssertTrue(active.isUsingAlternateOrigin)
        let req = try active.request("system/info")
        XCTAssertEqual(req.url?.host, "192.168.10.20")
        XCTAssertEqual(active.origin, wan)

        // Session renewal keeps alternateOrigin and activeOrigin intact
        let fresh = GallerySession(
            origin: wan,
            displayName: "Admin",
            cookie: "lumina_admin_session=tok2",
            proof: "proof2",
            expires: Date().addingTimeInterval(7200),
            scope: UUID(),
            username: "admin",
            role: "admin",
            account: account
        )
        let renewed = try profiles.renew(active, confirmed: account, fresh: fresh)
        XCTAssertEqual(renewed.scope, base.scope)
        XCTAssertEqual(renewed.alternateOrigin, lan)
        XCTAssertEqual(renewed.activeOrigin, lan)
    }

    func testTransferRulesAlternateEndpointOrderingAndLegacyDecode() throws {
        let wan = "https://backup.example.com:18370"
        let lan = "https://10.0.0.12:18370"
        XCTAssertEqual(TransferRules.preferredEndpoints(primary: wan, alternate: lan), [lan, wan])
        XCTAssertEqual(TransferRules.preferredEndpoints(primary: lan, alternate: wan), [lan, wan])
        XCTAssertEqual(TransferRules.preferredEndpoints(primary: wan, alternate: "http://10.0.0.12:18370"), [wan])

        // Legacy rules JSON without alternateEndpoints decodes cleanly
        let legacy = #"{"onlyCharging":true,"pauseOnLowPower":true,"ssid":"","notifications":false,"live":true,"maxParallel":2,"webLinks":{},"endpoints":["https://backup.example.com:18370"],"automatic":{"endpoint":"","scope":"","albumIDs":[],"allLibrary":false,"kind":"","range":"","iCloud":false,"omitScreenshots":false,"omitRecordings":false,"omitHidden":true}}"#
        let rules = try JSONDecoder().decode(TransferRules.self, from: Data(legacy.utf8))
        XCTAssertTrue(rules.alternateEndpoints.isEmpty)
        XCTAssertEqual(rules.endpoints, [wan])
    }

    // MARK: - #2 HLS Playlist Validation & Rewriting

    func testHLSPlaylistRewriterAndSecurityGuards() throws {
        let session = GallerySession(
            origin: URL(string: "https://photos.example.com")!,
            displayName: "Tester",
            cookie: "lumina_admin_session=ok",
            proof: "p",
            expires: .distantFuture,
            scope: UUID()
        )
        let api = GalleryAPI(session: session, wifiOnly: true)
        let video = RemotePhoto(
            id: 42,
            filename: "trip.mov",
            mediaType: "video",
            takenAtTs: 1_700_000_000_000,
            fileSize: 50_000_000,
            mtimeMs: 1_700_000_000_000,
            hasLivePhoto: false,
            isFavorite: false,
            durationMs: 12_000,
            locationName: nil,
            contentKey: nil,
            isMissing: false
        )

        let playlistReq = try HLSPlaylistRewriter.playlistRequest(api: api, photo: video, quality: .fullHD)
        XCTAssertEqual(playlistReq.url?.absoluteString, "https://photos.example.com/api/media/42/hls/index.m3u8?quality=1080")
        XCTAssertFalse(playlistReq.allowsCellularAccess)

        let segReq = try HLSPlaylistRewriter.segmentRequest(api: api, photo: video, segment: "seg-00002.ts", quality: .hd)
        XCTAssertEqual(segReq.url?.absoluteString, "https://photos.example.com/api/media/42/hls/seg-00002.ts?quality=720")

        let m3u8 = """
        #EXTM3U
        #EXT-X-VERSION:3
        #EXT-X-TARGETDURATION:4
        #EXT-X-PLAYLIST-TYPE:VOD
        #EXTINF:4.000,
        seg-00000.ts?quality=1080
        #EXTINF:4.000,
        seg-00001.ts?quality=1080
        #EXT-X-ENDLIST
        """
        let rewritten = try String(
            decoding: HLSPlaylistRewriter.rewritePlaylist(m3u8, photoID: 42, quality: .fullHD),
            as: UTF8.self
        )
        XCTAssertTrue(rewritten.contains("lumina-hls://media/42/hls/seg-00000.ts?quality=1080"))
        XCTAssertTrue(rewritten.contains("lumina-hls://media/42/hls/seg-00001.ts?quality=1080"))

        XCTAssertThrowsError(try HLSPlaylistRewriter.rewritePlaylist("#EXTM3U\nhttps://evil.invalid/a.ts\n", photoID: 42, quality: .hd))
        XCTAssertThrowsError(try HLSPlaylistRewriter.rewritePlaylist("#EXTM3U\n../seg-00000.ts\n", photoID: 42, quality: .hd))
        XCTAssertThrowsError(try HLSPlaylistRewriter.segmentRequest(api: api, photo: video, segment: "../x.ts", quality: .hd))

        // Master playlist parsing & traversal rejection
        let masterReq = try HLSPlaylistRewriter.masterPlaylistRequest(api: api, photo: video)
        XCTAssertEqual(masterReq.url?.absoluteString, "https://photos.example.com/api/media/42/hls/master.m3u8")
        let master = """
        #EXTM3U
        #EXT-X-VERSION:3
        #EXT-X-INDEPENDENT-SEGMENTS
        #EXT-X-STREAM-INF:BANDWIDTH=4800000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
        index.m3u8?quality=1080
        #EXT-X-STREAM-INF:BANDWIDTH=2700000,RESOLUTION=1280x720,CODECS="avc1.640028,mp4a.40.2"
        index.m3u8?quality=720
        """
        let variants = try HLSPlaylistRewriter.parseMasterPlaylist(master)
        XCTAssertEqual(variants.count, 2)
        XCTAssertEqual(variants[0].quality, .fullHD)
        XCTAssertEqual(variants[0].bandwidth, 4_800_000)
        XCTAssertEqual(variants[1].quality, .hd)
        XCTAssertThrowsError(try HLSPlaylistRewriter.parseMasterPlaylist("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nhttps://evil.invalid/index.m3u8\n"))
    }

    func testHLSLocalProxyListenerInterruptionAndRestartHealth() async throws {
        let session = GallerySession(
            origin: URL(string: "https://photos.example.com")!,
            displayName: "Tester",
            cookie: "lumina_admin_session=ok",
            proof: "p",
            expires: .distantFuture,
            scope: UUID()
        )
        let api = GalleryAPI(session: session, wifiOnly: false)
        let video = RemotePhoto(
            id: 77,
            filename: "clip.mov",
            mediaType: "video",
            takenAtTs: 1_700_000_000_000,
            fileSize: 10_000_000,
            mtimeMs: 1_700_000_000_000,
            hasLivePhoto: false,
            isFavorite: false,
            durationMs: 8_000,
            locationName: nil,
            contentKey: nil,
            isMissing: false
        )
        let playlist = Data("#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4.000,\nseg-00000.ts?quality=720\n#EXT-X-ENDLIST\n".utf8)
        let proxy = HLSLocalProxy(api: api, photo: video, quality: .hd, initialPlaylist: playlist)
        defer { proxy.stop() }
        let url = try await proxy.start()
        XCTAssertTrue(url.absoluteString.hasPrefix("http://127.0.0.1:"))
        XCTAssertTrue(proxy.isHealthy)
        XCTAssertFalse(proxy.needsRestart)

        // Simulate iOS background suspension invalidating the loopback listener
        proxy.markListenerInterrupted()
        XCTAssertFalse(proxy.isHealthy)
        XCTAssertTrue(proxy.needsRestart)

        // Stop clears needsRestart so torn-down proxies do not spuriously trigger restart
        proxy.stop()
        XCTAssertFalse(proxy.isHealthy)
        XCTAssertFalse(proxy.needsRestart)
    }

    // MARK: - #5 Canonical Localization-Ready Schema Compatibility

    func testCanonicalAndLegacySchemaInteroperability() throws {
        let legacyAdj = #"{"turn":1,"exposure":0.25,"crop":0.8,"x":0.5,"y":0.5,"ratio":"方形","filter":"黑白"}"#
        let canonicalAdj = #"{"turn":1,"exposure":0.25,"crop":0.8,"x":0.5,"y":0.5,"ratio":"square","filter":"mono"}"#
        let fromLegacy = try JSONDecoder().decode(Adjustments.self, from: Data(legacyAdj.utf8))
        let fromCanonical = try JSONDecoder().decode(Adjustments.self, from: Data(canonicalAdj.utf8))
        XCTAssertEqual(fromLegacy, fromCanonical)
        XCTAssertEqual(fromCanonical.cropRatio, .square)
        XCTAssertEqual(fromCanonical.filterPreset, .mono)

        let legacyOrigin = try JSONDecoder().decode(EditVersion.Origin.self, from: Data(#""批量调整""#.utf8))
        let canonicalOrigin = try JSONDecoder().decode(EditVersion.Origin.self, from: Data(#""batch""#.utf8))
        XCTAssertEqual(legacyOrigin, .batch)
        XCTAssertEqual(canonicalOrigin, .batch)
        XCTAssertEqual(canonicalOrigin.canonicalID, "batch")

        XCTAssertEqual(StorySound(anyValue: "无配乐"), StorySound.none)
        XCTAssertEqual(StorySound(anyValue: "none"), StorySound.none)
        XCTAssertEqual(StorySound(anyValue: "自选音频"), .custom)
        XCTAssertEqual(StorySound(anyValue: "custom"), .custom)

        XCTAssertEqual(ReviewKind(anyValue: "完全重复"), .exact)
        XCTAssertEqual(ReviewKind(anyValue: "exact"), .exact)
        XCTAssertEqual(ReviewKind(anyValue: "连拍"), .burst)
        XCTAssertEqual(ReviewKind(anyValue: "burst"), .burst)
    }
}
