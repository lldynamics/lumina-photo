import AVFoundation
import CryptoKit
import Foundation
import Network
import os

// AVFoundation may request through EOF even when requestedLength is zero.
// Count already supplied bytes from the original offset when resuming a seek.
enum PlaybackByteRange {
    static func remaining(total: Int64, requestedOffset: Int64, currentOffset: Int64,
                          requestedLength: Int, toEnd: Bool) -> Range<Int64>? {
        guard requestedOffset >= 0, requestedOffset <= total, currentOffset >= 0,
              toEnd || requestedLength >= 0 else { return nil }
        let start = max(currentOffset, requestedOffset)
        let end = toEnd ? total : requestedOffset + min(total - requestedOffset, Int64(requestedLength))
        guard start <= end else { return nil }
        return start..<end
    }
}

// Capture the byte range on AVFoundation's delegate queue. Keep the request
// retained until retirement, so ObjectIdentifier cannot be reused while a job
// is still removing itself. Detached readers only call these queue-bound methods.
final class PlaybackRequest: @unchecked Sendable {
    private let request: AVAssetResourceLoadingRequest
    private let queue: DispatchQueue
    let offset: Int64, current: Int64, length: Int, toEnd: Bool

    init(_ request: AVAssetResourceLoadingRequest, data: AVAssetResourceLoadingDataRequest, queue: DispatchQueue) {
        dispatchPrecondition(condition: .onQueue(queue))
        self.request = request
        self.queue = queue
        offset = data.requestedOffset
        current = data.currentOffset
        length = data.requestedLength
        toEnd = data.requestsAllDataToEndOfResource
    }

    func respond(_ bytes: Data) throws {
        try queue.sync {
            guard !Task.isCancelled, !request.isCancelled, !request.isFinished,
                  let data = request.dataRequest else { throw CancellationError() }
            data.respond(with: bytes)
        }
    }

    func finish(_ error: Error?, retire: @escaping @Sendable () -> Bool) {
        queue.async { [self] in
            let active = retire()
            guard !request.isCancelled, !request.isFinished else { return }
            if !active || error is CancellationError { request.finishLoading(with: CocoaError(.userCancelled)) }
            else if let error { request.finishLoading(with: error) }
            else { request.finishLoading() }
        }
    }
}

enum MovieQuality: String, CaseIterable, Sendable {
    case original = "原画", fullHD = "1080p", hd = "720p", download = "下载播放"
    var transcoded: Bool { self == .fullHD || self == .hd }
    var displayTitle: String { String(localized: String.LocalizationValue(rawValue)) }

    func request(api: GalleryAPI, photo: RemotePhoto, start: Double) throws -> URLRequest {
        guard transcoded, photo.mediaType == "video", photo.isMissing != true,
              start.isFinite, start >= 0 else { throw GalleryError.invalid }
        var query = ["transcode": "1", "quality": self == .hd ? "720" : "1080"]
        if start > 0 {
            query["start"] = String(format: "%.2f", locale: Locale(identifier: "en_US_POSIX"), start)
        }
        var request = try api.downloadRequest("media/\(photo.id)/video", query: query)
        request.timeoutInterval = 90
        return request
    }

    var qualityParam: String { self == .hd ? "720" : "1080" }
}

/// Validates and rewrites authenticated NAS HLS playlists onto the private `lumina-hls://`
/// scheme so AVFoundation only ever fetches playlists and `.ts` segments through `GalleryTransport`.
enum HLSPlaylistRewriter {
    static let scheme = "lumina-hls"

    static func isValidSegmentName(_ name: String) -> Bool {
        guard name.hasPrefix("seg-"), name.hasSuffix(".ts"), name.count == 12 else { return false }
        let digits = name.dropFirst(4).dropLast(3)
        return digits.count == 5 && digits.allSatisfy(\.isASCII) && digits.allSatisfy(\.isNumber)
    }

    // Only the VOD grammar emitted by buildHlsPlaylist is safe to hand to AVPlayer.
    // Unknown directives can reference additional resources outside the proxy.
    private static func validDirective(_ line: String) -> Bool {
        switch line {
        case "#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-MEDIA-SEQUENCE:0",
             "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-ENDLIST":
            return true
        default:
            if line.hasPrefix("#EXT-X-TARGETDURATION:") {
                let value = line.dropFirst("#EXT-X-TARGETDURATION:".count)
                return (1...10).contains(Int(value) ?? 0)
            }
            guard line.hasPrefix("#EXTINF:"), line.last == "," else { return false }
            let value = line.dropFirst("#EXTINF:".count).dropLast()
            return value.utf8.allSatisfy { $0 == 46 || (48...57).contains($0) }
                && (Double(value) ?? 0) > 0
        }
    }

    static func masterPlaylistRequest(api: GalleryAPI, photo: RemotePhoto) throws -> URLRequest {
        guard photo.mediaType == "video", photo.isMissing != true else {
            throw GalleryError.invalid
        }
        var req = try api.downloadRequest("media/\(photo.id)/hls/master.m3u8")
        req.timeoutInterval = 20
        return req
    }

    static func playlistRequest(api: GalleryAPI, photo: RemotePhoto, quality: MovieQuality) throws -> URLRequest {
        guard quality.transcoded, photo.mediaType == "video", photo.isMissing != true else {
            throw GalleryError.invalid
        }
        var req = try api.downloadRequest("media/\(photo.id)/hls/index.m3u8", query: ["quality": quality.qualityParam])
        req.timeoutInterval = 20
        return req
    }

    static func segmentRequest(api: GalleryAPI, photo: RemotePhoto, segment: String, quality: MovieQuality) throws -> URLRequest {
        guard quality.transcoded, photo.mediaType == "video", photo.isMissing != true,
              isValidSegmentName(segment) else { throw GalleryError.invalid }
        var req = try api.downloadRequest("media/\(photo.id)/hls/\(segment)", query: ["quality": quality.qualityParam])
        req.timeoutInterval = 60
        return req
    }

    struct MasterVariant: Equatable, Sendable {
        let quality: MovieQuality
        let bandwidth: Int
        let uri: String
    }

    static func parseMasterPlaylist(_ raw: String) throws -> [MasterVariant] {
        let lines = raw.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map {
            String($0).trimmingCharacters(in: .whitespaces)
        }
        guard lines.first == "#EXTM3U" else { throw GalleryError.invalid }
        var variants = [MasterVariant]()
        var pendingBandwidth: Int?
        for line in lines.dropFirst() {
            if line.isEmpty { continue }
            if line.hasPrefix("#EXT-X-STREAM-INF:") {
                let attrs = line.dropFirst("#EXT-X-STREAM-INF:".count)
                var bw = 0
                for part in attrs.split(separator: ",") {
                    let kv = part.split(separator: "=", maxSplits: 1)
                    if kv.count == 2, kv[0].trimmingCharacters(in: .whitespaces) == "BANDWIDTH",
                       let parsed = Int(kv[1].trimmingCharacters(in: .whitespaces)) {
                        bw = parsed
                    }
                }
                pendingBandwidth = bw
                continue
            }
            if line.hasPrefix("#") { continue }
            guard let bw = pendingBandwidth else { continue }
            pendingBandwidth = nil
            guard !line.contains("://"), !line.contains(".."), !line.hasPrefix("/") else {
                throw GalleryError.invalid
            }
            guard line.hasPrefix("index.m3u8?") else { throw GalleryError.invalid }
            let quality: MovieQuality = line.contains("quality=720") ? .hd : .fullHD
            variants.append(MasterVariant(quality: quality, bandwidth: bw, uri: line))
        }
        guard !variants.isEmpty else { throw GalleryError.invalid }
        return variants
    }

    static func rewritePlaylist(
        _ raw: String,
        photoID: Int,
        quality: MovieQuality,
        relativeSegments: Bool = false
    ) throws -> Data {
        let lines = raw.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map(String.init)
        guard lines.first?.trimmingCharacters(in: .whitespaces) == "#EXTM3U" else {
            throw GalleryError.invalid
        }
        let q = quality.qualityParam
        var segmentCount = 0
        var rewritten = [String]()
        rewritten.reserveCapacity(lines.count)
        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty || trimmed.hasPrefix("#") {
                guard trimmed.isEmpty || validDirective(trimmed) else { throw GalleryError.invalid }
                rewritten.append(trimmed)
                continue
            }
            // Reject absolute URLs, schemes, or path traversals from untrusted playlists.
            guard !trimmed.contains("://"), !trimmed.contains(".."), !trimmed.hasPrefix("/") else {
                throw GalleryError.invalid
            }
            let baseName = trimmed.split(separator: "?", maxSplits: 1).first.map(String.init) ?? ""
            guard isValidSegmentName(baseName) else { throw GalleryError.invalid }
            segmentCount += 1
            if relativeSegments {
                rewritten.append("\(baseName)?quality=\(q)")
            } else {
                rewritten.append("\(scheme)://media/\(photoID)/hls/\(baseName)?quality=\(q)")
            }
        }
        guard segmentCount > 0 else { throw GalleryError.invalid }
        return Data((rewritten.joined(separator: "\n") + "\n").utf8)
    }
}

/// Loopback-only (`127.0.0.1`) ephemeral HLS proxy for AVPlayer.
/// CoreMedia's native HLS stack does not permit custom URL schemes on `.ts` media segments
/// (`CoreMediaErrorDomain -12881`); this proxy binds strictly to loopback with a 256-bit
/// per-session secret path token and forwards every playlist/segment fetch over authenticated
/// HTTPS `GalleryTransport` (preserving Cookie, `X-Lumina-Session-Proof`, TLS and `wifiOnly`).
/// State holds all mutable listener, connection and cache data under one lock.
final class HLSLocalProxy: Sendable {
    let api: GalleryAPI
    let photo: RemotePhoto
    let quality: MovieQuality
    private let token: String
    private let queue = DispatchQueue(label: "Lumina.hls.proxy", qos: .userInitiated)
    private struct State {
        var playlist: Data?
        var listener: NWListener?
        var connections = [ObjectIdentifier: NWConnection]()
        var tasks = [ObjectIdentifier: Task<Void, Never>]()
        var segmentCache = [(name: String, data: Data)]()
        var failure: Error?
        var listenerInterrupted = false
        var stopped = false
    }
    private let state: OSAllocatedUnfairLock<State>
    private let maxCachedSegments = 3
    var failure: Error? { state.withLock(\.failure) }
    var isHealthy: Bool { state.withLock { !$0.stopped && !$0.listenerInterrupted && $0.listener != nil } }
    var needsRestart: Bool { state.withLock { !$0.stopped && $0.listenerInterrupted } }

    init(api: GalleryAPI, photo: RemotePhoto, quality: MovieQuality, initialPlaylist: Data? = nil) {
        self.api = api
        self.photo = photo
        self.quality = quality
        self.token = SymmetricKey(size: .bits256).withUnsafeBytes {
            $0.map { String(format: "%02x", $0) }.joined()
        }
        self.state = OSAllocatedUnfairLock(initialState: State(playlist: initialPlaylist))
    }

    deinit { stop() }

    func start() async throws -> URL {
        try await withTaskCancellationHandler {
            try Task.checkCancellation()
            do {
                let url = try await startListening()
                try Task.checkCancellation()
                return url
            } catch {
                stop()
                throw error
            }
        } onCancel: {
            self.stop()
        }
    }

    private func startListening() async throws -> URL {
        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        let listener = try NWListener(using: params)
        listener.newConnectionHandler = { [weak self] connection in
            self?.accept(connection)
        }

        let port: UInt16 = try await withCheckedThrowingContinuation { continuation in
            let resumed = OSAllocatedUnfairLock(initialState: false)
            let resumeOnce: @Sendable (Result<UInt16, Error>) -> Void = { result in
                let shouldResume = resumed.withLock { done -> Bool in
                    if done { return false }
                    done = true
                    return true
                }
                if shouldResume { continuation.resume(with: result) }
            }
            listener.stateUpdateHandler = { [weak self, weak listener] state in
                switch state {
                case .ready:
                    if let p = listener?.port?.rawValue, p > 0 {
                        resumeOnce(.success(p))
                    } else {
                        resumeOnce(.failure(GalleryError.invalid))
                    }
                case .failed(let err):
                    let wasStarting = resumed.withLock { !$0 }
                    if wasStarting {
                        resumeOnce(.failure(err))
                    } else {
                        self?.markListenerInterrupted()
                    }
                case .cancelled:
                    let wasStarting = resumed.withLock { !$0 }
                    if wasStarting {
                        resumeOnce(.failure(CancellationError()))
                    } else {
                        self?.markListenerInterrupted()
                    }
                default:
                    break
                }
            }
            // Install handlers and start before making the listener cancellable by stop().
            let started = state.withLock { st -> Bool in
                guard !st.stopped else { return false }
                st.listener = listener
                listener.start(queue: queue)
                return true
            }
            if !started {
                listener.cancel()
                resumeOnce(.failure(CancellationError()))
            }
        }
        guard let url = URL(string: "http://127.0.0.1:\(port)/hls/\(token)/index.m3u8") else {
            stop()
            throw GalleryError.invalid
        }
        return url
    }

    /// Marks the listener as interrupted (e.g., iOS background suspension invalidated the
    /// loopback socket) without tearing down caller error state so the player can seamlessly restart.
    func markListenerInterrupted() {
        let listener = state.withLock { st -> NWListener? in
            guard !st.stopped else { return nil }
            st.listenerInterrupted = true
            let l = st.listener
            st.listener = nil
            return l
        }
        listener?.cancel()
    }

    func stop() {
        let (listener, conns, tasks) = state.withLock { st -> (NWListener?, [NWConnection], [Task<Void, Never>]) in
            st.stopped = true
            let l = st.listener
            st.listener = nil
            let c = Array(st.connections.values)
            st.connections.removeAll()
            let t = Array(st.tasks.values)
            st.tasks.removeAll()
            st.segmentCache.removeAll()
            st.playlist = nil
            return (l, c, t)
        }
        listener?.cancel()
        tasks.forEach { $0.cancel() }
        conns.forEach { $0.cancel() }
    }

    private func accept(_ connection: NWConnection) {
        let id = ObjectIdentifier(connection)
        let stopped = state.withLock { st -> Bool in
            if st.stopped { return true }
            st.connections[id] = connection
            return false
        }
        if stopped {
            connection.cancel()
            return
        }
        connection.stateUpdateHandler = { [weak self] st in
            if case .failed = st { self?.cleanup(id) }
            else if case .cancelled = st { self?.cleanup(id) }
        }
        connection.start(queue: queue)
        readHeader(connection, id: id, buffer: Data())
    }

    private func cleanup(_ id: ObjectIdentifier) {
        let (conn, task) = state.withLock { st -> (NWConnection?, Task<Void, Never>?) in
            (st.connections.removeValue(forKey: id), st.tasks.removeValue(forKey: id))
        }
        task?.cancel()
        conn?.cancel()
    }

    private func readHeader(_ connection: NWConnection, id: ObjectIdentifier, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { [weak self] data, _, isComplete, error in
            guard let self else { return }
            if error != nil { self.cleanup(id); return }
            var acc = buffer
            if let data { acc.append(data) }
            if acc.count > 16_384 {
                self.sendResponse(connection, id: id, status: "400 Bad Request", contentType: "text/plain", body: Data(), headOnly: false)
                return
            }
            let delimiter = Data([13, 10, 13, 10])
            if let range = acc.range(of: delimiter) {
                let headerText = String(decoding: acc[..<range.lowerBound], as: UTF8.self)
                self.handleHTTPRequest(headerText, connection: connection, id: id)
            } else if isComplete {
                self.cleanup(id)
            } else {
                self.readHeader(connection, id: id, buffer: acc)
            }
        }
    }

    private func handleHTTPRequest(_ header: String, connection: NWConnection, id: ObjectIdentifier) {
        guard let firstLine = header.split(separator: "\r\n", maxSplits: 1).first else {
            sendResponse(connection, id: id, status: "400 Bad Request", contentType: "text/plain", body: Data(), headOnly: false)
            return
        }
        let parts = firstLine.split(separator: " ")
        guard parts.count >= 2 else {
            sendResponse(connection, id: id, status: "400 Bad Request", contentType: "text/plain", body: Data(), headOnly: false)
            return
        }
        let method = String(parts[0])
        guard method == "GET" || method == "HEAD" else {
            sendResponse(connection, id: id, status: "405 Method Not Allowed", contentType: "text/plain", body: Data(), headOnly: false)
            return
        }
        let headOnly = (method == "HEAD")
        let rawTarget = String(parts[1])
        let pathOnly = rawTarget.split(separator: "?", maxSplits: 1).first.map(String.init) ?? ""
        let prefix = "/hls/\(token)/"
        guard pathOnly.hasPrefix(prefix) else {
            sendResponse(connection, id: id, status: "403 Forbidden", contentType: "text/plain", body: Data(), headOnly: headOnly)
            return
        }
        let leaf = String(pathOnly.dropFirst(prefix.count))
        let task = Task.detached(priority: .userInitiated) { [weak self] in
            guard let self else { return }
            do {
                let payload: Data
                let contentType: String
                if leaf == "index.m3u8" {
                    contentType = "application/vnd.apple.mpegurl; charset=utf-8"
                    if let cached = self.state.withLock(\.playlist) {
                        payload = cached
                    } else {
                        let req = try HLSPlaylistRewriter.playlistRequest(api: self.api, photo: self.photo, quality: self.quality)
                        let (raw, resp) = try await GalleryTransport.shared.galleryData(for: req, limit: 2 * 1024 * 1024)
                        try Task.checkCancellation()
                        try self.api.check(resp)
                        guard let text = String(data: raw, encoding: .utf8) else { throw GalleryError.invalid }
                        let rewritten = try HLSPlaylistRewriter.rewritePlaylist(
                            text, photoID: self.photo.id, quality: self.quality, relativeSegments: true
                        )
                        self.state.withLock { if !$0.stopped { $0.playlist = rewritten } }
                        payload = rewritten
                    }
                } else if HLSPlaylistRewriter.isValidSegmentName(leaf) {
                    contentType = "video/mp2t"
                    if let hit = self.state.withLock({ st in st.segmentCache.first(where: { $0.name == leaf })?.data }) {
                        payload = hit
                    } else {
                        let req = try HLSPlaylistRewriter.segmentRequest(api: self.api, photo: self.photo, segment: leaf, quality: self.quality)
                        let (bytes, resp) = try await GalleryTransport.shared.galleryData(for: req, limit: 32 * 1024 * 1024)
                        try Task.checkCancellation()
                        try self.api.check(resp)
                        guard !bytes.isEmpty else { throw GalleryError.invalid }
                        self.state.withLock { st in
                            guard !st.stopped else { return }
                            st.segmentCache.removeAll { $0.name == leaf }
                            st.segmentCache.append((leaf, bytes))
                            if st.segmentCache.count > self.maxCachedSegments {
                                st.segmentCache.removeFirst(st.segmentCache.count - self.maxCachedSegments)
                            }
                        }
                        payload = bytes
                    }
                } else {
                    self.sendResponse(connection, id: id, status: "404 Not Found", contentType: "text/plain", body: Data(), headOnly: headOnly)
                    return
                }
                try Task.checkCancellation()
                self.sendResponse(connection, id: id, status: "200 OK", contentType: contentType, body: payload, headOnly: headOnly)
            } catch is CancellationError {
                self.cleanup(id)
            } catch {
                self.state.withLock { if !$0.stopped && $0.failure == nil { $0.failure = error } }
                self.sendResponse(connection, id: id, status: "502 Bad Gateway", contentType: "text/plain", body: Data(), headOnly: headOnly)
            }
        }
        let cancelled = state.withLock { st -> Bool in
            guard !st.stopped, st.connections[id] === connection else { return true }
            st.tasks[id] = task
            return false
        }
        if cancelled {
            task.cancel()
            cleanup(id)
        }
    }

    private func sendResponse(
        _ connection: NWConnection,
        id: ObjectIdentifier,
        status: String,
        contentType: String,
        body: Data,
        headOnly: Bool
    ) {
        let head = "HTTP/1.1 \(status)\r\nContent-Type: \(contentType)\r\nContent-Length: \(body.count)\r\nCache-Control: no-store\r\nAccept-Ranges: none\r\nConnection: close\r\n\r\n"
        var wire = Data(head.utf8)
        if !headOnly && !body.isEmpty { wire.append(body) }
        connection.send(content: wire, isComplete: true, completion: .contentProcessed { [weak self] _ in
            self?.cleanup(id)
        })
    }
}

// Don't infer bandwidth from server startup time. Recommend a change only
// after waiting for media, never on an intentional pause or a local file.
struct MovieBuffering {
    private var since: ContinuousClock.Instant?
    private(set) var waiting = false
    private(set) var suggestion: MovieQuality?

    mutating func sample(stalled: Bool, quality: MovieQuality, shortSide: Int? = nil,
                         now: ContinuousClock.Instant = .now) {
        if stalled {
            if since == nil { since = now }
            if let since, since.duration(to: now) >= .seconds(4) {
                switch quality {
                case .original: suggestion = (shortSide ?? 0) > 1080 ? .fullHD : .hd
                case .fullHD: suggestion = .hd
                case .hd, .download: break
                }
            }
        } else {
            since = nil
            suggestion = nil
        }
        waiting = stalled
    }
}

// Scan only ISO BMFF top-level headers. In particular a split mdat must not
// be exposed to AVFoundation as though it were the end of the movie.
struct MovieFragments {
    private var header = [UInt8]()
    private var left: UInt64 = 0
    private var kind = ""
    private var initialized = false
    private var fragment = false
    private var hasMedia = false
    private var throughEOF = false

    mutating func boundaries(in block: Data) throws -> [Int] {
        var index = block.startIndex
        var ends = [Int]()
        while index < block.endIndex {
            if throughEOF {
                hasMedia = true
                break
            }
            if left == 0 {
                let extended = header.count >= 4 && header.prefix(4).elementsEqual([0, 0, 0, 1])
                let needed = extended ? 16 : 8
                let n = min(needed - header.count, block.endIndex - index)
                header.append(contentsOf: block[index..<(index + n)])
                index += n
                guard header.count == needed else { continue }
                var size = header.prefix(4).reduce(UInt64(0)) { ($0 << 8) | UInt64($1) }
                if size == 1 {
                    guard needed == 16 else { continue }
                    size = header.suffix(8).reduce(UInt64(0)) { ($0 << 8) | UInt64($1) }
                }
                kind = String(decoding: header[4..<8], as: UTF8.self)
                header.removeAll(keepingCapacity: true)
                if size == 0 && kind == "mdat" && needed == 8 {
                    throughEOF = true
                    hasMedia = false
                    continue
                }
                guard size >= needed, size <= Int64.max else { throw GalleryError.invalid }
                left = size - UInt64(needed)
                if kind == "mdat" && left == 0 { throw GalleryError.invalid }
            }
            let amount = Int(min(left, UInt64(block.endIndex - index)))
            left -= UInt64(amount)
            index += amount
            if left == 0 {
                switch kind {
                case "moov": initialized = true
                case "moof":
                    guard initialized, !fragment else { throw GalleryError.invalid }
                    fragment = true
                case "mdat":
                    hasMedia = true
                    if fragment { ends.append(index) }
                    fragment = false
                default: break
                }
            }
        }
        return ends
    }

    func finish() throws {
        guard header.isEmpty, left == 0, initialized,
              hasMedia, throughEOF || !fragment else { throw GalleryError.invalid }
    }
}

// URLSession delivers blocks on its serial delegate queue. Bound the producer
// while the consumer is writing or AVFoundation is opening a completed fragment.
private final class MovieResponse: NSObject, URLSessionDataDelegate, Sendable {
    let api: GalleryAPI
    private let progressiveMP4: Bool
    let pipe = AsyncThrowingStream<Data, Error>.makeStream()
    private let pending = OSAllocatedUnfairLock(initialState: 0)
    private let threshold = 1024 * 1024

    init(api: GalleryAPI, progressiveMP4: Bool = true) {
        self.api = api
        self.progressiveMP4 = progressiveMP4
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
        do {
            if progressiveMP4 || (response as? HTTPURLResponse)?.statusCode != 206 { try api.check(response) }
            guard !progressiveMP4 || response.mimeType == "video/mp4" else { throw GalleryError.invalid }
            completionHandler(.allow)
        } catch {
            pipe.continuation.finish(throwing: error)
            completionHandler(.cancel)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        pending.withLock {
            if $0 < threshold && $0 + data.count >= threshold { dataTask.suspend() }
            $0 += data.count
        }
        pipe.continuation.yield(data)
    }

    func consumed(_ count: Int, task: URLSessionDataTask) {
        pending.withLock {
            if $0 >= threshold && $0 - count < threshold { task.resume() }
            $0 -= count
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        pipe.continuation.finish(throwing: error)
    }
}

extension GalleryAPI {
    // URLSession.download creates its own temporary file before the caller can
    // set file protection. For unlocked media, protect even a partial download.
    func downloadMedia(_ request: URLRequest, directory: URL,
                       progress: ResourceProgress.Handler? = nil) async throws -> (URL, URLResponse) {
        guard unlockCookie != nil else {
            return try await GalleryTransport.shared.download(for: request, delegate: progress.map(ResourceProgress.init))
        }
        let file = directory.appending(path: ".private-" + UUID().uuidString)
        try Data().write(to: file, options: [.withoutOverwriting, .completeFileProtection])
        var complete = false
        defer { if !complete { try? FileManager.default.removeItem(at: file) } }
        let output = try FileHandle(forWritingTo: file)
        defer { try? output.close() }
        let response = MovieResponse(api: self, progressiveMP4: false)
        let transport = URLSession(configuration: GalleryTransport.shared.configuration, delegate: response, delegateQueue: nil)
        let task = transport.dataTask(with: request)
        defer { transport.invalidateAndCancel() }
        var total: Int64 = 0
        var last: ContinuousClock.Instant?
        task.resume()
        for try await data in response.pipe.stream {
            try Task.checkCancellation()
            guard !session.isLocked else { throw GalleryError.expired }
            try output.write(contentsOf: data)
            response.consumed(data.count, task: task)
            total += Int64(data.count)
            if last.map({ $0.duration(to: .now) >= .milliseconds(100) }) ?? true {
                progress?(total, task.countOfBytesExpectedToReceive)
                last = .now
            }
        }
        try Task.checkCancellation()
        guard total > 0, let received = task.response else { throw GalleryError.invalid }
        try output.close()
        complete = true
        progress?(total, total)
        return (file, received)
    }

    // A move to the background rotates the pending unlock nonce even if
    // there were no grants. Don't interrupt public picture-in-picture for
    // that alone. Any credential change or private grant still invalidates it.
    func permitsPlayback(with other: GalleryAPI?) -> Bool {
        guard let other, !session.isLocked, session == other.session, wifiOnly == other.wifiOnly else { return false }
        return (unlockCookie == nil && other.unlockCookie == nil) || matchesAccess(other)
    }

    // One authenticated response, one protected temporary file. Stop consuming
    // while the player snapshots the duration at an intact fragment boundary.
    func streamMovie(_ request: URLRequest, to url: URL,
                     progress: @MainActor @Sendable (Int64, Int64) -> Void,
                     playable: @MainActor @Sendable (Bool) async throws -> Void) async throws {
        try Data().write(to: url, options: unlockCookie == nil ? .withoutOverwriting : [.withoutOverwriting, .completeFileProtection])
        let output = try FileHandle(forWritingTo: url)
        defer { try? output.close() }
        let response = MovieResponse(api: self)
        let transport = URLSession(configuration: GalleryTransport.shared.configuration, delegate: response, delegateQueue: nil)
        let task = transport.dataTask(with: request)
        defer { transport.invalidateAndCancel() }
        var parser = MovieFragments()
        var total: Int64 = 0
        var lastUpdate: ContinuousClock.Instant?
        task.resume()
        for try await data in response.pipe.stream {
            try Task.checkCancellation()
            guard !session.isLocked else { throw GalleryError.expired }
            let ends = try parser.boundaries(in: data)
            if let end = ends.last {
                try output.write(contentsOf: data[..<end])
                try await playable(false)
                try output.write(contentsOf: data[end...])
            } else {
                try output.write(contentsOf: data)
            }
            total += Int64(data.count)
            response.consumed(data.count, task: task)
            if lastUpdate.map({ $0.duration(to: .now) >= .milliseconds(250) }) ?? true {
                await progress(total, task.countOfBytesExpectedToReceive)
                lastUpdate = .now
            }
        }
        try Task.checkCancellation()
        try parser.finish()
        if task.countOfBytesExpectedToReceive > 0 && total != task.countOfBytesExpectedToReceive {
            throw GalleryError.mismatch
        }
        await progress(total, total)
        try await playable(true)
    }
}
