import AVFoundation
import CryptoKit
import Foundation

enum PlaybackFixtures {
    private static func movie(_ id: Int) -> RemotePhoto {
        RemotePhoto(id: id, filename: "synthetic.mp4", mediaType: "video", takenAtTs: 100,
                    fileSize: 123, mtimeMs: 100, hasLivePhoto: false, isFavorite: false,
                    durationMs: 18000, locationName: nil, contentKey: nil, isMissing: false)
    }

    static func run() throws {
        let headers = Data([0,0,0,8]) + Data("moov".utf8) + Data([0,0,0,8]) + Data("moof".utf8)
        let payload = Data([0,0,0,1]) + Data("mdat".utf8) + Data([0,0,0,0,0,0,0,18,3,4])
        let bytes = headers + payload
        for cut in 1..<bytes.count {
            var reader = MovieFragments()
            let first = try reader.boundaries(in: bytes.prefix(cut))
            let tail = try reader.boundaries(in: bytes[cut...])
            precondition(first.isEmpty && tail == [bytes.count])
            try reader.finish()
        }
        let untilEOF = Data([0,0,0,0]) + Data("mdat".utf8)
        var streaming = MovieFragments()
        _ = try streaming.boundaries(in: headers + untilEOF)
        _ = try streaming.boundaries(in: Data([1]))
        try streaming.finish()
        let invalidExtended = Data([0,0,0,1]) + Data("mdat".utf8) + Data(repeating: 0, count: 8)
        for invalid in [Data(), bytes.dropLast(), headers, headers + Data([0,0,0,7]) + Data("mdat".utf8),
                        headers + untilEOF, bytes + untilEOF, headers + invalidExtended + Data([1])] {
            var reader = MovieFragments()
            do {
                _ = try reader.boundaries(in: invalid)
                try reader.finish()
                preconditionFailure("Invalid or incomplete movie")
            } catch GalleryError.invalid {}
        }
        let now = ContinuousClock.now
        for (quality, resolution, expected): (MovieQuality, Int, MovieQuality?) in [
            (.original, 2160, .fullHD), (.original, 1080, .hd), (.fullHD, 1080, .hd),
            (.hd, 720, nil), (.download, 2160, nil)
        ] {
            var status = MovieBuffering()
            status.sample(stalled: true, quality: quality, now: now)
            status.sample(stalled: true, quality: quality, now: now + .seconds(3))
            precondition(status.waiting && status.suggestion == nil)
            status.sample(stalled: true, quality: quality, shortSide: resolution, now: now + .seconds(4))
            precondition(status.suggestion == expected)
            status.sample(stalled: false, quality: quality)
            precondition(!status.waiting && status.suggestion == nil)
        }
        // HLS playlist/segment request validation & URI rewriting.
        let hlsSession = GallerySession(origin: URL(string: "https://nas.example")!, displayName: "Fixture",
                                        cookie: "lumina_admin_session=abc", proof: "p", expires: .distantFuture, scope: UUID())
        let hlsAPI = GalleryAPI(session: hlsSession, wifiOnly: true)
        let sampleMovie = movie(7)
        let hlsPlaylistReq = try HLSPlaylistRewriter.playlistRequest(api: hlsAPI, photo: sampleMovie, quality: .fullHD)
        precondition(hlsPlaylistReq.url?.absoluteString == "https://nas.example/api/media/7/hls/index.m3u8?quality=1080")
        precondition(!hlsPlaylistReq.allowsCellularAccess)
        let hlsSegReq = try HLSPlaylistRewriter.segmentRequest(api: hlsAPI, photo: sampleMovie, segment: "seg-00003.ts", quality: .hd)
        precondition(hlsSegReq.url?.absoluteString == "https://nas.example/api/media/7/hls/seg-00003.ts?quality=720")
        precondition(!HLSPlaylistRewriter.isValidSegmentName("../seg-00000.ts"))
        precondition(!HLSPlaylistRewriter.isValidSegmentName("seg-1.ts"))
        let sampleM3U8 = """
        #EXTM3U
        #EXT-X-VERSION:3
        #EXT-X-TARGETDURATION:4
        #EXT-X-PLAYLIST-TYPE:VOD
        #EXTINF:4.000,
        seg-00000.ts?quality=1080
        #EXTINF:2.500,
        seg-00001.ts?quality=1080
        #EXT-X-ENDLIST
        """
        let rewritten = try String(decoding: HLSPlaylistRewriter.rewritePlaylist(sampleM3U8, photoID: 7, quality: .fullHD), as: UTF8.self)
        precondition(rewritten.contains("lumina-hls://media/7/hls/seg-00000.ts?quality=1080"))
        precondition(rewritten.contains("lumina-hls://media/7/hls/seg-00001.ts?quality=1080"))
        for malicious in [
            "#EXTM3U\n#EXTINF:4.0,\nhttps://evil.invalid/seg-00000.ts\n#EXT-X-ENDLIST",
            "#EXTM3U\n#EXTINF:4.0,\n../secret.ts\n#EXT-X-ENDLIST",
            "not-a-playlist\nseg-00000.ts",
        ] {
            do {
                _ = try HLSPlaylistRewriter.rewritePlaylist(malicious, photoID: 7, quality: .fullHD)
                preconditionFailure("malicious playlist accepted")
            } catch {}
        }
        print("MP4 framing, HLS playlist rewriting and buffering policy passed")
    }

    @MainActor static func loopback() async throws {
        try run()
        guard CommandLine.arguments.count == 3, let url = URL(string: CommandLine.arguments[2]),
              url.scheme == "http", url.host == "127.0.0.1", url.port != nil else { throw GalleryError.invalid }
        let session = GallerySession(origin: url, displayName: "Fixture", cookie: "synthetic=1",
                                     proof: "fixture", expires: .distantFuture, scope: UUID())
        let api = GalleryAPI(session: session, wifiOnly: true)
        var changed = api
        changed.rotateUnlock(nil)
        precondition(api.permitsPlayback(with: changed))
        changed.rotateUnlock("private=1")
        precondition(!api.permitsPlayback(with: changed))
        let privateAccess = changed
        changed.rotateUnlock("private=1")
        precondition(!privateAccess.permitsPlayback(with: changed))
        precondition(!api.permitsPlayback(with: nil))
        precondition(!api.permitsPlayback(with: GalleryAPI(session: session.locked)))
        precondition(!api.permitsPlayback(with: GalleryAPI(session: session)))
        let folder = FileManager.default.temporaryDirectory.appending(path: "movie-fixture-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: folder) }
        for id in [1, 2] {
            let file = folder.appending(path: "\(id).mp4")
            let queue = MovieQueue(url: file)
            let player = queue.player
            defer { player.pause() }
            let request = try (id == 1 ? MovieQuality.hd : .fullHD).request(api: api, photo: movie(id), start: 1.25)
            precondition(!request.allowsCellularAccess)
            let video: AVPlayerItemVideoOutput
            if #available(macOS 27, *) { video = AVPlayerItemVideoOutput(pixelBufferAttributes: .init()) }
            else { video = AVPlayerItemVideoOutput(pixelBufferAttributes: nil) }
            func decoded(_ time: CMTime) -> Bool {
                if #available(macOS 27, *) { return video.pixelBufferAndDisplayTime(forItemTime: time).pixelBuffer != nil }
                else { return video.copyPixelBuffer(forItemTime: time, itemTimeForDisplay: nil) != nil }
            }
            var count: Int64 = 0
            let download = Task { @MainActor in
                try await api.streamMovie(request, to: file, progress: { bytes, _ in
                    precondition(bytes >= count)
                    count = bytes
                }, playable: { final in
                    let first = queue.received == 0
                    try await queue.append(final: final)
                    if first { player.currentItem?.add(video) }
                })
            }
            defer { download.cancel() }
            var previous = 0.0, ready = false, released = false
            let deadline = ContinuousClock.now + .seconds(15)
            while ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(50))
                queue.advance()
                let time = player.currentTime()
                guard time.seconds.isFinite else { continue }
                precondition(time.seconds >= previous - 0.08, "Player moved backwards at a fragment boundary")
                previous = time.seconds
                if !ready, previous > 0.1, decoded(time) {
                    precondition(!queue.finished && count > 0)
                    print("Decoded before EOF", id, previous, count)
                    ready = true
                }
                if ready, !released, id == 1 || queue.waitingForData {
                    if id == 2 { try await Task.sleep(for: .milliseconds(350)) }
                    let (_, response) = try await GalleryTransport.shared.data(from: url.appending(path: "release/\(id)"))
                    precondition((response as? HTTPURLResponse)?.statusCode == 200)
                    released = true
                }
                if previous > 3.25 && queue.finished { break }
            }
            precondition(ready && released && previous > 3.25 && queue.finished, "Playback did not resume \(previous)")
            try await download.value
            let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize
            precondition(size == Int(count))
        }
        for id in [3, 4, 5, 6] {
            let request = try MovieQuality.hd.request(api: api, photo: movie(id), start: 0)
            do {
                try await api.streamMovie(request, to: folder.appending(path: "\(id).mp4"),
                                          progress: { _,_ in }, playable: { _ in preconditionFailure() })
                preconditionFailure()
            } catch GalleryError.invalid where id == 3 || id == 6 {}
              catch GalleryError.loginRejected(let scope, _) where id == 4 && scope == session.scope {}
              catch GalleryError.unavailable(302) where id == 5 {}
        }
        // An abandoned quality must cancel even if the peer never sends EOF.
        let request = try MovieQuality.hd.request(api: api, photo: movie(7), start: 0)
        let signal = AsyncStream<Void>.makeStream()
        let stalled = Task {
            try await api.streamMovie(request, to: folder.appending(path: "cancel.mp4"), progress: { _,_ in },
                                      playable: { _ in signal.continuation.yield(()) })
        }
        for await _ in signal.stream { break }
        stalled.cancel()
        do { try await stalled.value; preconditionFailure() } catch is CancellationError {}
        try await cacheChecks(api, folder: folder)
        try await hlsLoopback(api: api)
        print("Progressive movie, HLS E2E seek/decode, HTTP rejection, underrun recovery and Live cache passed")
    }

    @MainActor private static func hlsLoopback(api: GalleryAPI) async throws {
        let photo = movie(20)
        let req = try HLSPlaylistRewriter.playlistRequest(api: api, photo: photo, quality: .fullHD)
        let (raw, resp) = try await GalleryTransport.shared.galleryData(for: req, limit: 1024 * 1024)
        try api.check(resp)
        let text = String(decoding: raw, as: UTF8.self)
        let rewritten = try HLSPlaylistRewriter.rewritePlaylist(text, photoID: photo.id, quality: .fullHD, relativeSegments: true)
        let proxy = HLSLocalProxy(api: api, photo: photo, quality: .fullHD, initialPlaylist: rewritten)
        defer { proxy.stop() }
        let localURL = try await proxy.start()
        let item = AVPlayerItem(url: localURL)
        let video: AVPlayerItemVideoOutput
        if #available(macOS 27, *) { video = AVPlayerItemVideoOutput(pixelBufferAttributes: .init()) }
        else { video = AVPlayerItemVideoOutput(pixelBufferAttributes: nil) }
        item.add(video)
        let player = AVPlayer(playerItem: item)
        defer { player.pause(); player.replaceCurrentItem(with: nil) }
        func decoded(_ time: CMTime) -> Bool {
            if #available(macOS 27, *) { return video.pixelBufferAndDisplayTime(forItemTime: time).pixelBuffer != nil }
            else { return video.copyPixelBuffer(forItemTime: time, itemTimeForDisplay: nil) != nil }
        }
        player.play()
        var sawFirst = false
        let d1 = ContinuousClock.now + .seconds(12)
        while ContinuousClock.now < d1 {
            try await Task.sleep(for: .milliseconds(50))
            if let err = proxy.failure { throw err }
            if item.status == .failed { throw item.error ?? GalleryError.invalid }
            let t = player.currentTime()
            if t.seconds.isFinite && t.seconds > 0.1 && decoded(t) {
                sawFirst = true
                break
            }
        }
        precondition(sawFirst, "HLS segment 0 did not decode")
        let dur = item.duration.seconds
        precondition(dur.isFinite && dur >= 7.5 && dur <= 8.5, "Unexpected HLS duration \(dur)")
        // Arbitrary seek straight into segment 1 (t = 5.0s)
        let sought = await player.seek(to: CMTime(seconds: 5.0, preferredTimescale: 600),
                                       toleranceBefore: .zero, toleranceAfter: .zero)
        precondition(sought, "HLS seek failed")
        var sawSecond = false
        let d2 = ContinuousClock.now + .seconds(12)
        while ContinuousClock.now < d2 {
            try await Task.sleep(for: .milliseconds(50))
            if let err = proxy.failure { throw err }
            if item.status == .failed { throw item.error ?? GalleryError.invalid }
            let t = player.currentTime()
            if t.seconds.isFinite && t.seconds >= 4.9 && decoded(t) {
                sawSecond = true
                break
            }
        }
        precondition(sawSecond, "HLS segment 1 did not decode after seek")
        print("HLS E2E loopback decoded seg-00000 and arbitrary-seek seg-00001 (duration \(String(format: "%.2f", dur))s)")
    }

    @MainActor private static func cacheChecks(_ api: GalleryAPI, folder: URL) async throws {
        let bytes = Data("validated live pair".utf8)
        let digest = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        let cache = LiveMotionCache()
        func read(_ id: Int, via service: GalleryAPI, from store: LiveMotionCache, hash: String) async throws {
            let photo = RemotePhoto(id: id, filename: "live.jpg", mediaType: "photo", takenAtTs: 100,
                fileSize: 12, mtimeMs: 100, hasLivePhoto: true, isFavorite: false, durationMs: nil,
                locationName: nil, contentKey: String(repeating: "a", count: 64) + ":" + hash, isMissing: false)
            let directory = folder.appending(path: UUID().uuidString)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
            let file = try await store.file(photo, api: service, directory: directory, progress: nil, current: { true })
            let data = try Data(contentsOf: file)
            precondition(data == bytes)
        }
        for id in [10, 10, 11, 12, 13, 10] {
            try await read(id, via: api, from: cache, hash: digest)
        }
        cache.clear()
        try await read(10, via: api, from: cache, hash: digest)
        var changed = api
        changed.rotateUnlock(nil)
        try await read(10, via: changed, from: cache, hash: digest)
        let account = GallerySession(origin: api.session.origin, displayName: "Other", cookie: "synthetic=1",
                                     proof: "fixture", expires: .distantFuture, scope: UUID())
        try await read(10, via: GalleryAPI(session: account), from: cache, hash: digest)
        changed.rotateUnlock("private=1")
        let small = LiveMotionCache(limit: bytes.count - 1)
        let brief = LiveMotionCache(lifetime: .milliseconds(20))
        for _ in 0..<2 {
            try await read(14, via: changed, from: cache, hash: digest)
            try await read(15, via: api, from: small, hash: digest)
            try await read(16, via: api, from: brief, hash: digest)
            try await Task.sleep(for: .milliseconds(40))
            do {
                try await read(17, via: api, from: cache, hash: String(repeating: "b", count: 64))
                preconditionFailure()
            } catch GalleryError.mismatch {}
        }
    }
}
