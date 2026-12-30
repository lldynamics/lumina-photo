#if targetEnvironment(simulator)
import CryptoKit
import Photos
import UIKit

// Only the disposable app can see these counters. A gate lets a second consumer
// arrive after dispatch, without relying on a slow network or a wall-clock race.
// lock guards counts and holds. Waiting on a removed gate never holds that lock.
private final class FixtureTraffic: @unchecked Sendable {
    private let lock = NSLock()
    private var counts = [String: Int]()
    private var holds = [String: DispatchSemaphore]()

    func record(_ key: String) {
        let hold = lock.withLock {
            counts[key, default: 0] += 1
            return holds.removeValue(forKey: key)
        }
        if let hold, hold.wait(timeout: .now() + 3) == .timedOut {
            lock.withLock { counts["timeout", default: 0] += 1 }
        }
    }

    func count(_ key: String) -> Int { lock.withLock { counts[key, default: 0] } }

    func hold(_ key: String) -> DispatchSemaphore {
        let gate = DispatchSemaphore(value: 0)
        lock.withLock { holds[key] = gate }
        return gate
    }

    func waitFor(_ key: String, _ n: Int = 1) async throws {
        for _ in 0..<200 {
            if count(key) >= n { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        throw URLError(.timedOut)
    }
}

// No live hosts or real credentials. The isolated URLSession configuration
// in prepare.py installs this protocol only in the disposable test app.
// Shared fixtures are immutable or synchronized by FixtureTraffic.
final class FixtureRequests: URLProtocol, @unchecked Sendable {
    fileprivate static let traffic = FixtureTraffic()
    static let clip = Data()
    // A single synthetic pixel, decoded by the production UIImage path.
    static let pixel = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")!

    private static func thumbnails(_ ids: [Int]) -> Data {
        var rows = [[String: Any]](), body = Data()
        for id in ids {
            traffic.record("thumb-\(id)")
            let status = [712: "denied", 713: "pending", 717: "missing"][id] ?? "ok"
            let stamp = id == 717 ? 0 : id == 714 ? 101 : 100
            rows.append(["id": id, "mtimeMs": stamp, "status": status,
                         "byteLength": status == "ok" ? pixel.count : 0])
            if status == "ok" { body.append(pixel) }
        }
        let header = try! JSONSerialization.data(withJSONObject: ["version": 1, "items": rows])
        var bytes = Data("LMT1".utf8)
        withUnsafeBytes(of: UInt32(header.count).littleEndian) { bytes.append(contentsOf: $0) }
        return bytes + header + body
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    static func photo(_ id: Int) -> RemotePhoto {
        let today = WallDate.key(Date())
        return RemotePhoto(id: id, filename: "sample-\(id).jpg", mediaType: "photo",
            takenAtTs: WallDate.date(today).timeIntervalSince1970 * 1000, fileSize: 4321, mtimeMs: 100,
            hasLivePhoto: false, isFavorite: false, durationMs: nil, locationName: id == 3 ? "苏州" : "北京",
            contentKey: nil, isMissing: false, libraryId: 1, wallDay: today, wallOrder: "capture",
            sourceVersion: String(repeating: "a", count: 64))
    }

    static let statusBytes = Data(repeating: 37, count: 4321)
    static func statusPhoto(missing: Bool, verified: Bool) -> RemotePhoto {
        let digest = SHA256.hash(data: statusBytes).map { String(format: "%02x", $0) }.joined()
        return RemotePhoto(id: 1201, filename: "sample-1201.jpg", mediaType: "photo",
            takenAtTs: 1_710_000_000_000, fileSize: Int64(statusBytes.count), mtimeMs: 100,
            hasLivePhoto: false, isFavorite: false, durationMs: nil, locationName: nil,
            contentKey: verified ? digest : nil, isMissing: missing, libraryId: 1, sourceVersion: "fixture-version")
    }

    override func startLoading() {
        guard let url = request.url, url.host == "synthetic.invalid" else {
            client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL))
            return
        }
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let data: Data
        var code = 200
        let testingThumbs = ProcessInfo.processInfo.arguments.contains("-ThumbnailRequests")
        var headers = ["Content-Type": "application/json"]
        switch url.path {
        case "/api/media/1800/video":
            let movie = Self.clip
            guard !movie.isEmpty, let range = movie.range(of: Data("mdat".utf8)) else {
                client?.urlProtocol(self, didFailWithError: URLError(.resourceUnavailable))
                return
            }
            headers["Content-Type"] = "video/mp4"
            if let quality = query.first(where: { $0.name == "quality" })?.value {
                let start = query.first(where: { $0.name == "start" })?.value.flatMap(Double.init) ?? 0
                if quality == "1080" {
                    // Hold the next fragment until the user cancels by switching quality.
                    let box = range.lowerBound - 4
                    let length = movie[box..<range.lowerBound].reduce(0) { $0 * 256 + Int($1) }
                    let reply = HTTPURLResponse(url: url, statusCode: code, httpVersion: "HTTP/1.1", headerFields: headers)!
                    client?.urlProtocol(self, didReceive: reply, cacheStoragePolicy: .notAllowed)
                    client?.urlProtocol(self, didLoad: movie.prefix(box + length))
                    return
                }
                Self.traffic.record(start >= 1.9 ? "movie-resumed" : "movie-zero")
                data = movie
            } else {
                let bounds = request.value(forHTTPHeaderField: "Range")?.dropFirst(6).split(separator: "-").compactMap { Int($0) } ?? []
                guard bounds.count == 2, bounds[0] <= bounds[1], bounds[1] < movie.count else {
                    client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
                    return
                }
                headers["Content-Range"] = "bytes \(bounds[0])-\(bounds[1])/\(movie.count)"
                code = 206
                data = movie.subdata(in: bounds[0]..<(bounds[1] + 1))
            }
        case "/v1/verify/precheck":
            // Two full batches of identical synthetic resources.
            let item = PrecheckVerdict.Item(sha256: String(repeating: "a", count: 64), role: "photo",
                                            present: true, backed: true)
            let verdict = PrecheckVerdict(items: [item], complete: true, backupPresent: true,
                                          syntheticOnly: false, cleanupRoleEligible: true)
            struct Reply: Encodable { let previewOnly = true; let items: [PrecheckVerdict] }
            data = try! JSONEncoder().encode(Reply(items: Array(repeating: verdict, count: 80)))
        case "/v1/receipts/batch":
            data = Data(#"{"receipts":{}}"#.utf8)
        case let path where path.hasPrefix("/v1/receipts/"):
            code = 404
            data = Data("{}".utf8)
        case "/api/auth/login", "/api/auth/renew":
            Self.traffic.record(url.path)
            if url.path == "/api/auth/renew", ProcessInfo.processInfo.arguments.contains("-RenewUnavailable") {
                client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
                return
            }
            headers["Set-Cookie"] = "lumina_user_session=fixture; Path=/; Max-Age=2592000; Secure; HttpOnly"
            headers["x-lumina-session-proof"] = "fixture"
            data = Data(#"{"status":{"authenticated":true,"currentUser":{"id":8,"username":"fixture","displayName":"合成图库","role":"member"}}}"#.utf8)
        case "/api/media/thumbs/sm-batch" where testingThumbs:
            let ids = query.first { $0.name == "ids" }?.value?.split(separator: ",").compactMap { Int($0) } ?? []
            Self.traffic.record("batch")
            if ids.count > 48 || ids.isEmpty || Set(ids).count != ids.count { code = 400 }
            if ids.contains(715) { headers["Cache-Control"] = "private, no-store" }
            if ids.contains(719) { code = 404 }
            data = Self.thumbnails(ids)
        case let path where testingThumbs && path.hasSuffix("/thumb/sm"):
            Self.traffic.record(path)
            headers["Content-Type"] = "image/png"
            data = Self.pixel
        case "/api/media/1/live-video":
            // Record playback requests even after the user lifts their finger.
            DispatchQueue.main.async {
                NotificationCenter.default.post(name: Notification.Name("fixture.liveVideo"), object: nil)
            }
            client?.urlProtocol(self, didFailWithError: URLError(.resourceUnavailable))
            return
        case "/api/media/1/hdr", "/api/media/4/hdr":
            let id = url.path == "/api/media/1/hdr" ? 1 : 4
            var photo = Self.photo(id)
            photo.isHDR = true
            if id == 4 { photo.sourceVersion = String(repeating: "b", count: 64) }
            data = try! JSONEncoder().encode(photo)
        case "/api/media/1" where request.httpMethod == "PATCH":
            data = Data("{}".utf8)
        case "/api/timeline/selection":
            data = Data(#"{"buckets":[{"ids":[1]}]}"#.utf8)
        case "/api/media/1201/original":
            headers["Content-Type"] = "image/jpeg"
            headers["Content-Length"] = String(Self.statusBytes.count)
            data = Self.statusBytes
        case "/api/mobile/pick-draft":
            if query.contains(where: { $0.name == "summary" && $0.value == "1" }) {
                data = Data(#"{"revision":"fixture","removed":0,"summary":{"count":5,"viewed":3}}"#.utf8)
            } else {
                let versions = Dictionary(uniqueKeysWithValues: (1...5).map { (String($0), String(repeating: "a", count: 64)) })
                let draft: [String: Any] = ["ids": Array(1...5), "versions": versions, "marks": "stf", "preferred": 1,
                                            "batchSize": 20, "batchStart": 0, "review": false]
                data = try! JSONSerialization.data(withJSONObject: ["revision": "fixture", "removed": 0, "draft": draft])
            }
        case "/api/timeline/items":
            // Keep this synthetic read pending until the UI explicitly cancels it.
            if ProcessInfo.processInfo.arguments.contains("-SlowDraft") { return }
            let ids = query.first { $0.name == "ids" }?.value?.split(separator: ",").compactMap { Int($0) } ?? []
            if ids == [1201] && query.contains(where: { $0.name == "contentKey" && $0.value == "verify" }) {
                if ProcessInfo.processInfo.arguments.contains("-StatusNetworkFailure") {
                    client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
                    return
                }
                data = try! JSONEncoder().encode(["items": [Self.statusPhoto(missing: false, verified: true)]])
            } else {
                data = try! JSONEncoder().encode(["items": ids.map(Self.photo)])
            }
        case "/api/timeline/wall":
            if query.contains(where: { $0.name == "revision" }) {
                Self.traffic.record("window")
                data = try! JSONEncoder().encode(["items": (1...3).map(Self.photo)])
            } else {
                Self.traffic.record("catalog")
                let day = WallDate.key(Date())
                data = Data("{\"days\":[{\"stamp\":\"\(day)\",\"count\":3,\"sample\":1}],\"revision\":\"sample\"}".utf8)
            }
        case "/api/ai/search":
            data = Data(#"{"items":[]}"#.utf8)
        case "/api/family/from-trip":
            data = Data("{\"id\":42}".utf8)
        default:
            client?.urlProtocol(self, didFailWithError: URLError(.resourceUnavailable))
            return
        }
        let response = HTTPURLResponse(url: url, statusCode: code, httpVersion: nil,
                                       headerFields: headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
}
#endif
