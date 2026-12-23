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
        var headers = ["Content-Type": "application/json"]
        switch url.path {
        case "/api/auth/login", "/api/auth/renew":
            headers["Set-Cookie"] = "lumina_user_session=fixture; Path=/; Max-Age=2592000; Secure; HttpOnly"
            headers["x-lumina-session-proof"] = "fixture"
            data = Data(#"{"status":{"authenticated":true,"currentUser":{"id":8,"username":"fixture","displayName":"合成图库","role":"member"}}}"#.utf8)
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
        case "/api/ai/search":
            data = Data(#"{"items":[]}"#.utf8)
        case "/api/family/from-trip":
            data = Data("{\"id\":42}".utf8)
        default:
            client?.urlProtocol(self, didFailWithError: URLError(.resourceUnavailable))
            return
        }
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                                       headerFields: headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
}

private struct SearchDraftFixture: View {
    @State private var model = PhotoSearch()
    @FocusState private var focus: Bool
    var body: some View {
        ScrollView {
            SearchOptions(model: model, years: [], focus: $focus, nativeField: true)
            if model.checkedNAS { Text("已完成合成查询") }
        }.onAppear {
            model.restore(GalleryStore.shared)
            model.history.recent = [SearchPreset(text: "合成海边", mode: 2)]
        }
    }
}

private struct RatingTargetsFixture: View {
    @State private var rating = 3

    var body: some View {
        VStack(alignment: .leading) {
            StarRatingControl(rating: rating) { rating = $0 }
            Text("n:\(rating)").accessibilityIdentifier("fixture.rating")
        }
        .frame(width: 232)
        .dynamicTypeSize(.accessibility3)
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
        } else if arguments.contains("-ConnectionStatus") {
            let work = TransferAutomation.shared.work
            VStack {
                BackupConnection(work: work, fallback: "等待验证连接")
                Button("开始验证") { work.checkingStatus = true }
                Button("证书异常") {
                    work.checkingStatus = false
                    work.statusError = TransferRules.connectionError(URLError(.serverCertificateUntrusted))
                }
                Button("验证通过") {
                    work.statusError = nil
                    work.serverStatus = ServerStatus(ok: true, syntheticOnly: false, backupMounted: true)
                }
            }
        } else if arguments.contains("-RatingTargets") {
            RatingTargetsFixture()
        } else if arguments.contains("-BackupGrid") {
            FixtureBackup()
        } else if arguments.contains("-Retention") || arguments.contains("-Studio") {
            RetentionFixture(studio: arguments.contains("-Studio"))
        } else if arguments.contains("-RealRoot") {
            GalleryRoot()
        } else {
            FixtureWall()
                .environment(GalleryStore.shared)
                .environmentObject(TransferAutomation.shared.work)
        }
    }
}

// Each run uses its own scope, generated original and isolated keychain service.
private struct RetentionFixture: View {
    let studio: Bool
    @State private var status = "准备临时离线相册"
    @State private var store: GalleryStore?
    @State private var item: GalleryItem?

    var body: some View {
        Group {
            if let store, let item, studio {
                PhotoStudio(item: item).environment(store)
            } else {
                Text(status).accessibilityIdentifier("fixture.retention")
            }
        }.task { await exercise() }
    }

    private func exercise() async {
        do {
            let scope = UUID()
            let account = NASAccount(id: 8, username: "fixture", displayName: "合成图库", role: "member")
            let session = GallerySession(origin: URL(string: "https://synthetic.invalid")!, displayName: account.displayName,
                cookie: "lumina_user_session=synthetic", proof: "fixture", expires: Date().addingTimeInterval(3600),
                scope: scope, username: account.username, role: account.role, account: account)
            let bytes = UIGraphicsImageRenderer(size: CGSize(width: 320, height: 240)).jpegData(withCompressionQuality: 0.8) { ctx in
                UIColor.systemTeal.setFill()
                ctx.fill(CGRect(x: 0, y: 0, width: 320, height: 240))
            }
            let digest = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            let photo = RemotePhoto(id: 1, filename: "fixture.jpg", mediaType: "photo", takenAtTs: 1000,
                fileSize: Int64(bytes.count), mtimeMs: 100, hasLivePhoto: false, isFavorite: false, durationMs: nil,
                locationName: nil, contentKey: digest, isMissing: false, libraryId: 1)
            let id = UUID()
            let dir = URL.applicationSupportDirectory.appending(path: "SavedAlbums/\(scope)/\(id)")
            let file = dir.appending(path: "1/original.jpg")
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try bytes.write(to: file)
            let album = SavedAlbum(id: id, title: "合成离线相册", date: Date(), source: "", bytes: photo.fileSize,
                entries: [.init(id: 1, video: false, original: "original.jpg", motion: nil, photo: photo)], directory: dir)
            try JSONEncoder().encode(album).write(to: dir.appending(path: "album.json"))
            let switching = ProcessInfo.processInfo.arguments.contains("-SwitchRetention")
            try GalleryKeychain.save(.init(sessions: [session], selected: switching ? nil : scope))
            let library = GalleryStore()
            if switching {
                guard library.api == nil, let saved = library.profiles.sessions.first else { throw GalleryError.invalid }
                await library.selectProfile(saved)
            }
            await library.reloadOffline()
            guard library.savedOriginals[1] != nil else { throw GalleryError.invalid }
            if studio {
                library.offline = true
                store = library
                item = GalleryItem(local: nil, remote: photo)
                return
            }
            if !switching { await library.renewIfNeeded() }
            guard let current = library.api?.session, current.expires > session.expires,
                  current.scope == scope else { throw GalleryError.noExtension }
            await library.forget(current, expired: true)
            let locked = try GalleryKeychain.read()
            guard library.api == nil, library.savedOriginals.isEmpty, locked.active == current.locked,
                  await OfflineFiles.shared.file(photo, session: current) == nil,
                  try Data(contentsOf: file) == bytes else { throw GalleryError.access }
            let restored = GalleryStore()
            guard restored.api == nil else { throw GalleryError.access }
            try await restored.renew(current.locked, passcode: "fixture")
            await restored.reloadOffline()
            guard restored.visibleScope == scope, restored.savedOriginals[1]?.identity == photo.identity,
                  let fresh = restored.api?.session, try Data(contentsOf: file) == bytes else { throw GalleryError.mismatch }
            await restored.forget(fresh)
            guard restored.api == nil, !FileManager.default.fileExists(atPath: file.path) else { throw GalleryError.invalid }
            status = "续期、锁定、重启、重验、退出通过"
        } catch { status = error.localizedDescription }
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
    @State private var liveRequests = 0
    @State private var chosenCondition = ""
    @State private var showCondition = false
    @State private var showPicking = false
    private let args = ProcessInfo.processInfo.arguments

    // Only synthetic in-memory NAS rows and generated geometric images. No
    // connection, account, local asset identifiers or access request.
    private static func fixture(_ index: Int, date: Date, live: Bool = false) -> GalleryItem {
        let remote = RemotePhoto(id: index + 1, filename: "sample-\(index + 1).jpg", mediaType: "photo",
            takenAtTs: date.timeIntervalSince1970 * 1000, fileSize: 4321, mtimeMs: 100,
            hasLivePhoto: live, isFavorite: index.isMultiple(of: 10), durationMs: nil,
            locationName: nil, contentKey: live ? String(repeating: "a", count: 64) + ":" + String(repeating: "b", count: 64) : nil,
            isMissing: false, isHDR: false)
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
            else if args.contains("-SearchDraft") { SearchDraftFixture() }
            else if args.contains("-SingleBackup") {
                StatusSheet(item: rows[0])
            } else if args.contains("-HDRViewer") {
                hdrViewer
            } else if args.contains("-LiveViewer") {
                GalleryViewer(selection: .init(id: rows[0].id, items: rows, index: 0)) { position = $0 }
                    .overlay(alignment: .trailing) {
                        Text(String(liveRequests)).accessibilityIdentifier("fixture.liveRequests")
                            .allowsHitTesting(false)
                            .onReceive(NotificationCenter.default.publisher(for: Notification.Name("fixture.liveVideo"))) { _ in
                                liveRequests += 1
                            }
                    }
            } else if args.contains("-ReleasePreview") {
                GalleryViewer(selection: .init(id: rows[0].id, items: Array(rows.prefix(3)), index: 0),
                              previewOnly: true) { position = $0 }
                    .overlay(alignment: .topLeading) {
                        Text(position).accessibilityIdentifier("fixture.previewPosition").allowsHitTesting(false)
                    }
            }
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
            } else if args.contains("-Triage") || args.contains("-NASTriage") {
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

    private var hdrViewer: some View {
        GalleryViewer(selection: .init(id: rows[0].id, items: rows, index: 0),
            paging: ViewerPaging(snapshot: { grid }, available: { _ in false }, load: { _ in })) { position = $0 }
            .overlay(alignment: .trailing) {
                if grid.items.count == rows.count {
                    Button("追加一页") {
                        grid = GridSnapshot(rows + [GalleryItem(local: nil, remote: FixtureRequests.photo(5))])
                    }
                } else {
                    Button("替换原件") {
                        var replaced = rows
                        replaced[0].remote?.sourceVersion = String(repeating: "b", count: 64)
                        grid = GridSnapshot(replaced)
                    }
                }
            }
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
        if args.contains("-SingleBackup") {
            let local = LocalPhoto(id: "fixture-only", date: base, modified: 32, video: false, live: false, duration: 0, favorite: false)
            rows = [GalleryItem(local: local)]
            return
        }
        if args.contains("-LiveViewer") || args.contains("-HDRViewer") || args.contains("-NASTriage") || args.contains("-SearchDraft") || args.contains("-TriageResume") || args.contains("-Trip") || args.contains("-TripExcerpt") ||
            args.contains("-SlowDraft") || args.contains("-EmptyHandoff") {
            let account = UUID(uuidString: ProcessInfo.processInfo.environment["LUMINA_FIXTURE_SCOPE"]!)!
            GalleryStore.shared.api = GalleryAPI(session: GallerySession(origin: URL(string: "https://synthetic.invalid")!,
                displayName: "合成图库", cookie: "test=1", proof: "fixture", expires: .distantFuture, scope: account, role: "member"))
            data = (1...24).map { GalleryItem(local: nil, remote: FixtureRequests.photo($0)) }
            if args.contains("-LiveViewer") {
                data = [Self.fixture(0, date: base, live: true), Self.fixture(1, date: base)]
            } else if args.contains("-HDRViewer") {
                data = Array(data.prefix(4))
                data[1].remote?.isHDR = false
                data[2].remote?.isHDR = true
                grid = GridSnapshot(data)
            }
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
