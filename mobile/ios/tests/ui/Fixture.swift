// App entry appended only to an isolated Simulator build by prepare.py.
#if targetEnvironment(simulator)
import Photos

// No live hosts or real credentials. The isolated URLSession configuration
// in prepare.py installs this protocol only in the disposable test app.
final class FixtureRequests: URLProtocol, @unchecked Sendable {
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

    override func startLoading() {
        guard let url = request.url, url.host == "synthetic.invalid" else {
            client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL))
            return
        }
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let data: Data
        switch url.path {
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
            data = try! JSONEncoder().encode(["items": ids.map(Self.photo)])
        case "/api/timeline/wall":
            if query.contains(where: { $0.name == "revision" }) {
                data = try! JSONEncoder().encode(["items": (1...3).map(Self.photo)])
            } else {
                let day = WallDate.key(Date())
                data = Data("{\"days\":[{\"stamp\":\"\(day)\",\"count\":3,\"sample\":1}],\"revision\":\"sample\"}".utf8)
            }
        case "/api/family/from-trip":
            data = Data("{\"id\":42}".utf8)
        default:
            client?.urlProtocol(self, didFailWithError: URLError(.resourceUnavailable))
            return
        }
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                                       headerFields: ["Content-Type":"application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
}

private struct FixtureEntry: View {
    private let arguments = ProcessInfo.processInfo.arguments
    var body: some View {
        if PHPhotoLibrary.authorizationStatus(for: .readWrite) != .notDetermined {
            Text("测试包已有照片访问设置，停止测试")
        } else if arguments.contains("-SampleRestore") || arguments.contains("-SampleCancel") {
            let cancel = arguments.contains("-SampleCancel")
            let receipts = (1...6).map { number in
                let part = AssetPart(sha256: String(repeating: "a", count: 64), bytes: 100, role: "photo")
                return Receipt(id: "r\(number)", label: "合成样本 \(number)", parts: [part], totalBytes: 100,
                    reused: false, fromLocalCache: true, cleanupAllowedByAsset: false, backupVerified: false,
                    serverEligible: false, syntheticOnly: true, ingestStatus: "pending",
                    receiptId: String(repeating: "f", count: 64), isVideo: false, scope: "test", resourceCount: 1)
            }
            BackupSampleView(receipts: receipts) { row in
                try await Task.sleep(for: .milliseconds(cancel ? 20_000 : 80))
                if row.id == "r2" { throw BackupSample.Issue.missing }
                return "照片已解码"
            }
        } else if arguments.contains("-BackupGrid") {
            FixtureBackup()
        } else if arguments.contains("-RealRoot") {
            GalleryRoot()
        } else {
            FixtureWall()
                .environment(GalleryStore.shared)
                .environmentObject(TransferAutomation.shared.work)
        }
    }
}

private struct FixtureBackup: View {
    @State private var status = ""
    private let queue: [QueueEntry] = [QueueState.waiting, .active, .paused, .failed].enumerated().flatMap { i, state in
        (0...i).map { j in
            QueueEntry(target: .init(id: "\(i)-\(j)", albumName: nil), label: "合成任务", state: state)
        }
    }
    private let receipts: [Receipt] = ReceiptStage.allCases.enumerated().flatMap { i, stage in
        (0..<(i + 5)).map { j in
            let part = AssetPart(sha256: String(repeating: "c", count: 64), bytes: 100, role: "photo")
            return Receipt(id: "\(i)-\(j)", label: "合成回执", parts: [part], totalBytes: 100, reused: false,
                           fromLocalCache: stage == .unconfirmed, cleanupAllowedByAsset: true, backupVerified: stage == .verified,
                           serverEligible: false, syntheticOnly: false,
                           ingestStatus: stage == .ingest ? "pending" : stage == .ingestFailed ? "failed" : "imported",
                           isVideo: false, scope: "synthetic")
        }
    }
    var body: some View {
        VStack {
            BackupStatusGrid(counts: BackupCounts(queue: queue, results: receipts)) { state in
                status = "\(state.rawValue) · \(queue.filter(state.matches).count)"
            } showReceipts: { state in
                let filter = ReceiptFilter.forStage(state)
                let rows = receipts.filter { ReceiptFilter.forStage(.category($0)) == filter }
                status = "\(filter.rawValue) · \(rows.count)"
            }
            Text(status.isEmpty ? "合成清单" : status).accessibilityIdentifier("fixture.filtered")
        }.padding()
    }
}

private struct FixtureWall: View {
    @State private var grid = GridSnapshot()
    @State private var rows: [GalleryItem] = []
    @State private var newer = true
    @State private var older = true
    @State private var position = ""
    @State private var chosenCondition = ""
    @State private var showCondition = false
    @State private var showPicking = false
    private let args = ProcessInfo.processInfo.arguments

    // Only synthetic in-memory NAS rows and generated geometric images. No
    // connection, account, local asset identifiers or access request.
    private static func fixture(_ index: Int, date: Date) -> GalleryItem {
        let remote = RemotePhoto(id: index + 1, filename: "sample-\(index + 1).jpg", mediaType: "photo",
            takenAtTs: date.timeIntervalSince1970 * 1000, fileSize: 4321, mtimeMs: 100,
            hasLivePhoto: false, isFavorite: index.isMultiple(of: 10), durationMs: nil,
            locationName: nil, contentKey: nil, isMissing: false)
        return GalleryItem(local: nil, remote: remote)
    }

    private static func seedImages(_ items: [GalleryItem]) {
        let cache = ThumbnailMemoryCache.shared
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let size = CGSize(width: 180, height: 144)
        let renderer = UIGraphicsImageRenderer(size: size, format: format)
        for item in items {
            let n = item.remote!.id
            let sample = renderer.image { ctx in
                UIColor(hue: CGFloat(n % 22) / 22, saturation: 0.65, brightness: 0.78, alpha: 1).setFill()
                ctx.fill(CGRect(origin: .zero, size: size))
                UIColor.white.withAlphaComponent(0.45).setFill()
                ctx.cgContext.fillEllipse(in: CGRect(x: 40, y: 22, width: 100, height: 100))
                ("\(n)" as NSString).draw(at: CGPoint(x: 58, y: 55), withAttributes: [.font: UIFont.boldSystemFont(ofSize: 26)])
            }
            for large in [true,false] {
                cache.insert(sample, for: cache.key(item: item, scope: GalleryStore.shared.visibleScope, large: large, cover: false))
            }
            cache.insert(sample, for: cache.key(item: item, scope: GalleryStore.shared.visibleScope, large: false, cover: true))
        }
    }

    var body: some View {
        Group {
            if rows.isEmpty { ProgressView() }
            else if args.contains("-PageForward") || args.contains("-PageBackward") {
                viewer
            } else if args.contains("-WallFollow") {
                NavigationStack {
                    GalleryWall(grid: grid, home: true, paging: ViewerPaging(
                        snapshot: { grid }, available: { !$0 && older }, load: { previous in
                            guard !previous, older else { return }
                            older = false
                            let feed = WallFeed.build(rows, order: .capture, phone: true, records: [:], catalog: nil)
                            grid = GridSnapshot(feed.items, position: grid.position, feed: feed)
                        }
                    )) { EmptyView() } footer: { EmptyView() }
                    .navigationTitle("照片").navigationBarTitleDisplayMode(.inline)
                }
            } else if args.contains("-TriageResume") || args.contains("-SlowDraft") {
                Button("进入挑片") { showPicking = true }
                    .fullScreenCover(isPresented: $showPicking) { PhotoTriageSheet(items: rows) }
            } else if args.contains("-EmptyHandoff") {
                NavigationStack {
                    GalleryWall(grid: GridSnapshot(), home: true) { Text("没有匹配的照片") } footer: { EmptyView() }
                }
            } else if args.contains("-TripExcerpt") {
                ExcerptSheet(excerpt: WallExcerpt(title: "旅行片段", grid: GridSnapshot(Array(rows.prefix(2))), isTrip: true))
            } else if args.contains("-Trip") {
                NavigationStack { List { TripDraftSection(preset: TripCriteria(seed: Array(rows.prefix(2)))) } }
            } else if args.contains("-Triage") {
                PhotoTriageSheet(items: Array(rows.prefix(4)))
            } else if args.contains("-Plan") {
                let story = StoryDraft(title: "合成旅行", slides: Array(rows.prefix(3)))
                let record = MovieRecord(story, options: story.slides)
                NavigationStack {
                    StudioResume(module: .drafts, snapshot: .init(movies: [record])).padding()
                }
            } else if args.contains("-Compare4") || args.contains("-Compare2") {
                PhotoCompare(photos: Array(rows.prefix(args.contains("-Compare4") ? 4 : 2)))
            } else if args.contains("-Conditions") {
                VStack {
                    Button("修改条件") { showCondition = true }
                    Text(chosenCondition).accessibilityIdentifier("fixture.condition")
                }.sheet(isPresented: $showCondition) {
                    ConditionEditor(token: .init(index: 0, value: "去年", facet: nil)) { word, _ in
                        chosenCondition = word ?? "已移除"
                    }
                }
            } else if args.contains("-Organize") {
                NavigationStack { OrganizationCenter() }
            } else {
                NavigationStack {
                    GalleryWall(grid: grid, home: true, bulk: SelectionSource(title: "合成相册") { span, progress in
                        for end in stride(from: 256, to: rows.count, by: 256) { progress(end, rows.count) }
                        progress(rows.count,rows.count)
                        return try span.filter(rows)
                    }) {
                        PhotoFilters(source: .constant(.all), favorites: .constant(false), filter: .constant(.all))
                    } footer: { EmptyView() }
                    .navigationTitle("照片").navigationBarTitleDisplayMode(.inline)
                }
            }
        }.task { if rows.isEmpty { prepare() } }
    }

    private var viewer: some View {
        let forward = args.contains("-PageForward")
        let start = forward ? 255 : 0
        let slice = Array(rows[256..<512])
        return GalleryViewer(selection: .init(id: slice[start].id, items: slice, index: start),
            paging: ViewerPaging(snapshot: { grid }, available: { $0 ? newer : older }, load: { previous in
                if previous { newer = false } else { older = false }
                let changed = Array(rows[(newer ? 256 : 0)..<(older ? 512 : 768)])
                grid = GridSnapshot(changed)
            })) { last in position = last }
            .overlay(alignment: .topLeading) {
                Text("\(position) · \(grid.items.count)").font(.caption)
                    .accessibilityIdentifier("fixture.viewer").allowsHitTesting(false)
            }
    }

    private func prepare() {
        let base = WallDate.date("2026-12-15")
        var data = [GalleryItem]()
        if args.contains("-TriageResume") || args.contains("-Trip") || args.contains("-TripExcerpt") ||
            args.contains("-SlowDraft") || args.contains("-EmptyHandoff") {
            let account = UUID(uuidString: ProcessInfo.processInfo.environment["LUMINA_FIXTURE_SCOPE"]!)!
            GalleryStore.shared.api = GalleryAPI(session: GallerySession(origin: URL(string: "https://synthetic.invalid")!,
                displayName: "合成图库", cookie: "test=1", proof: "fixture", expires: .distantFuture, scope: account, role: "member"))
            data = (1...24).map { GalleryItem(local: nil, remote: FixtureRequests.photo($0)) }
            Self.seedImages(data)
            rows = data
            return
        }
        if args.contains("-WallFollow") {
            for index in 0..<24 {
                let day = WallDate.calendar.date(byAdding: .month, value: -index, to: base)!
                data.append(Self.fixture(index, date: day))
            }
            Self.seedImages(data)
            let feed = WallFeed.build(Array(data.prefix(3)), order: .capture, phone: true, records: [:], catalog: nil)
            grid = GridSnapshot(feed.items, position: "follow." + UUID().uuidString, feed: feed)
            rows = data
            return
        }
        for i in 0..<1480 {
            let day = WallDate.calendar.date(byAdding: .month, value: -(i / 20), to: base)!
            data.append(Self.fixture(i, date: day.addingTimeInterval(-Double(i % 20) * 1000)))
        }
        Self.seedImages(Array(data.prefix(96)) + Array(data[240..<275]) + Array(data[496..<530]) + Array(data[890..<922]))
        if args.contains("-PageForward") || args.contains("-PageBackward") {
            grid = GridSnapshot(Array(data[256..<512]))
            position = args.contains("-PageForward") ? "n:512" : "n:257"
        } else {
            let subset = args.contains("-Range") ? Array(data.prefix(256)) : data
            let feed = WallFeed.build(subset, order: .capture, phone: true, records: [:], catalog: nil)
            grid = GridSnapshot(feed.items, position: "fixture." + UUID().uuidString, feed: feed)
        }
        rows = data
    }
}
#endif
