// App entry appended only to an isolated Simulator build by prepare.py.
#if targetEnvironment(simulator)
import AVKit
import CryptoKit
import Photos
import UIKit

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
        } else if arguments.contains("-PiPLifecycle") {
            Text(MovieFixture.checkPiPCleanup()).accessibilityIdentifier("fixture.pip")
        } else if arguments.contains("-MovieStream") {
            MovieFixture().environment(GalleryStore.shared)
        } else if arguments.contains("-VaultPlayback") || arguments.contains("-VaultFailure") {
            VaultPlaybackFixture(badKey: arguments.contains("-VaultFailure"))
        } else if arguments.contains("-SampleRestore") || arguments.contains("-SampleCancel") || arguments.contains("-RecoveryReceipts") {
            let cancel = arguments.contains("-SampleCancel")
            let receipts = (1...6).map { number in
                let part = AssetPart(sha256: String(repeating: "a", count: 64), bytes: 100, role: "photo")
                return Receipt(id: "r\(number)", label: "合成样本 \(number)", parts: [part], totalBytes: 100,
                    reused: false, fromLocalCache: true, cleanupAllowedByAsset: false, backupVerified: false,
                    serverEligible: false, syntheticOnly: true, ingestStatus: "pending",
                    receiptId: String(repeating: "f", count: 64), isVideo: false, scope: "test", resourceCount: 1)
            }
            if arguments.contains("-RecoveryReceipts") {
                BackupSampleView(receipts: [], loadRecovery: { _ in
                    TransferStore.RecoveryPage(receipts: receipts, cursor: nil, invalid: 0)
                }, forgetRecovery: { handles in
                    guard handles == ["r1"] else { throw TransferStore.ReleaseReadError.changed }
                }) { _ in "照片已解码" }
            } else {
                BackupSampleView(receipts: receipts) { row in
                    try await Task.sleep(for: .milliseconds(cancel ? 20_000 : 80))
                    if row.id == "r2" { throw BackupSample.Issue.missing }
                    return "照片已解码"
                }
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
                Button("配对临期") {
                    let deadline = Int64(Date.now.addingTimeInterval(5 * 86_400).timeIntervalSince1970 * 1000)
                    work.serverStatus = ServerStatus(ok: true, syntheticOnly: false, backupMounted: true,
                                                     pairingExpiresAt: deadline)
                }
            }
        } else if arguments.contains("-RatingTargets") {
            RatingTargetsFixture()
        } else if arguments.contains("-BackupHealth") {
            TransferView()
                .onAppear {
                    let work = TransferAutomation.shared.work
                    work.serverStatus = ServerStatus(ok: true, syntheticOnly: true, backupMounted: false,
                                                     exportEnabled: true, targetBound: false, exportReady: true)
                }
        } else if arguments.contains("-TemporaryQueue") || arguments.contains("-DamagedQueue") {
            TransferView(startAt: .queue).onAppear {
                let work = TransferAutomation.shared.work
                work.restoreIssue = arguments.contains("-TemporaryQueue") ? .unavailable : .invalidQueue
                work.message = work.restoreIssue?.localizedDescription ?? ""
            }
        } else if arguments.contains("-BackupGrid") {
            FixtureBackup()
        } else if arguments.contains("-QueuePage") {
            TransferView(startAt: .queue).onAppear {
                let work = TransferAutomation.shared.work
                let rows = (0..<124).map { n in
                    QueueEntry(target: .init(id: "queue-\(n)", albumName: nil), label: "合成任务 \(n)",
                               state: n == 123 ? .failed : n == 122 ? .paused : .waiting)
                }
                // The disposable app is relaunched between tests. Keep these
                // SQLite rows separate from the single-photo receiver fixture.
                let scope = ProcessInfo.processInfo.environment["LUMINA_FIXTURE_SCOPE"]!
                work.queueEndpoint = "https://synthetic.invalid/queue/\(scope)"
                try! work.store.saveQueue(rows, endpoint: work.queueEndpoint)
                work.queue = IndexedUploadQueue(rows)
            }
        } else if arguments.contains("-ReleaseSelection") {
            ReleaseSelectionFixture()
        } else if arguments.contains("-ReleaseProgress") {
            ReleaseProgressFixture()
        } else if arguments.contains("-GalleryRefresh") {
            GalleryRoot().overlay { GalleryRefreshFixture() }
        } else if arguments.contains("-DownloadSafety") {
            DownloadSafetyFixture()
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

private struct MovieFixture: View {
    // Replay delegate ordering without starting system PiP or touching shared playback.
    static func checkPiPCleanup() -> String {
        let registry = PiPRegistry()
        let first = AVPlayerViewController(), next = AVPlayerViewController()
        let a = AVPlayer(), b = AVPlayer()
        first.player = a
        next.player = b
        var released = [String]()
        registry.playerViewControllerWillStartPictureInPicture(first)
        registry.registerCleanup(for: a) { released.append("a") }
        registry.playerViewControllerWillStartPictureInPicture(first)
        guard released.isEmpty, registry.isActive(for: a) else { return "重复回调误释放" }

        registry.playerViewControllerWillStartPictureInPicture(next)
        registry.registerCleanup(for: b) { released.append("b") }
        registry.playerViewControllerDidStopPictureInPicture(first)
        guard released == ["a"], registry.isActive(for: b) else { return "播放器替换异常" }

        registry.playerViewController(next, failedToStartPictureInPictureWithError: CancellationError())
        registry.playerViewControllerDidStopPictureInPicture(next)
        guard released == ["a", "b"], !registry.isActive(for: b) else { return "启动失败收尾异常" }

        registry.playerViewControllerWillStartPictureInPicture(first)
        registry.registerCleanup(for: a) { released.append("c") }
        registry.playerViewControllerDidStopPictureInPicture(first)
        registry.playerViewControllerDidStopPictureInPicture(first)
        guard released == ["a", "b", "c"], !registry.isActive(for: a) else { return "正常停止收尾异常" }
        registry.playerViewControllerWillStartPictureInPicture(first)
        registry.registerCleanup(for: a) { released.append("d") }
        registry.stopAll()
        registry.stopAll()
        registry.playerViewControllerDidStopPictureInPicture(first)
        guard released == ["a", "b", "c", "d"], !registry.isActive(for: a), first.player == nil else {
            return "失权后画中画未停止"
        }
        registry.bind(b, expires: .distantPast)
        registry.playerViewControllerWillStartPictureInPicture(next)
        guard !registry.isActive(for: b), next.player == nil else { return "过期视频启动画中画" }
        return "画中画回调收尾通过"
    }

    @State private var item: GalleryItem?
    @State private var counts = ""
    var body: some View {
        VStack {
            Text(counts).accessibilityIdentifier("fixture.movie")
            if let item { MoviePage(item: item) }
        }.task {
            guard !FixtureRequests.clip.isEmpty else { counts = "需要 server 的 ffmpeg-static"; return }
            GalleryStore.shared.api = GalleryAPI(session: GallerySession(origin: URL(string: "https://synthetic.invalid")!,
                displayName: "合成图库", cookie: "test=1", proof: "fixture", expires: .distantFuture, scope: UUID()))
            let store = GalleryStore.shared
            guard let download = store.playbackAPI(for: .download),
                  let request = try? download.downloadRequest("media/1800/video"),
                  !request.allowsCellularAccess, store.api?.wifiOnly == false,
                  store.playbackAPI(for: .hd)?.wifiOnly == false else { counts = "下载网络策略错误"; return }
            item = GalleryItem(local: nil, remote: RemotePhoto(id: 1800, filename: "clip.mp4", mediaType: "video",
                takenAtTs: 0, fileSize: Int64(FixtureRequests.clip.count), mtimeMs: 123,
                hasLivePhoto: false, isFavorite: false, durationMs: 12000, locationName: nil, contentKey: nil, isMissing: false))
            let traffic = FixtureRequests.traffic
            while !Task.isCancelled {
                counts = "\(traffic.count("movie-resumed")) / \(traffic.count("movie-zero"))"
                try? await Task.sleep(for: .milliseconds(200))
            }
        }
    }
}

// Exercise the real client's batching against FixtureRequests. Only the
// resulting progress values reach this view; no deletion or Photos calls.
private struct ReleaseProgressFixture: View {
    @State private var updates = [SpaceReleaseScanProgress]()
    @State private var index = 0
    @State private var ready = false
    @State private var failed = false

    var body: some View {
        List {
            if failed {
                Text("批次回调错误")
            } else if ready {
                SpaceReleaseProgressView(phase: phase)
            } else {
                ProgressView()
            }
        }
        .dynamicTypeSize(.accessibility2)
        .safeAreaInset(edge: .bottom) {
            Button("下一阶段") { index += 1 }.disabled(!ready || index >= 5)
        }
        .task {
            do {
                let client = try NASClient(endpoint: "https://synthetic.invalid", token: String(repeating: "x", count: 32))
                let part = AssetPart(sha256: String(repeating: "a", count: 64), bytes: 13, role: "photo")
                _ = try await client.precheckBatch(Array(repeating: [part], count: 160), supported: true) {
                    updates.append(.precheck(done: $0, total: $1))
                }
                let ids = (0..<102).map { String(format: "%064x", $0) }
                _ = try await client.fetchReceiptStatuses(ids + [ids[0], "invalid"], supported: true) {
                    updates.append(.receipts(done: $0, total: $1))
                }
                _ = try await client.fetchReceiptStatuses(Array(ids.prefix(5)), supported: false) {
                    updates.append(.receipts(done: $0, total: $1))
                }
                ready = updates == [
                    .precheck(done: 0, total: 160), .precheck(done: 80, total: 160), .precheck(done: 160, total: 160),
                    .receipts(done: 0, total: 102), .receipts(done: 100, total: 102), .receipts(done: 102, total: 102),
                    .receipts(done: 0, total: 5), .receipts(done: 4, total: 5), .receipts(done: 5, total: 5)
                ]
                failed = !ready
            } catch { failed = true }
        }
    }

    private var phase: SpaceReleaseProgressView.Phase {
        switch index {
        case 0: .scan(.local(read: 160, checked: 100, total: 160, eligible: 75))
        case 1: .scan(updates[1])
        case 2: .scan(updates[4])
        case 3: .verify(SpaceReleaseVerifyProgress(
            done: 48, total: 160, passed: 46, passedBytes: 64_000_000, skipped: 2, currentLabel: "sample.mov",
            startedAt: .now - .seconds(8), verifiedThisRun: 32_000_000, remainingBytes: 160_000_000
        ))
        case 4: .commit(.verifying(batch: 2, batches: 3, done: 16, total: 43))
        default: .commit(.systemConfirmation(count: 43))
        }
    }
}

// Observe the production root with no Photos access. An unnecessary local
// refresh advances localGeneration even when there are no accessible assets.
private struct GalleryRefreshFixture: View {
    @ObservedObject private var work = TransferAutomation.shared.work
    @State private var start: Int?
    @State private var finished = false

    var body: some View {
        let store = GalleryStore.shared
        VStack {
            if let start {
                Text("刷新 \(store.localGeneration - start) 次")
                    .accessibilityIdentifier("fixture.refreshCount")
                if work.running {
                    Button("结束只读预览") {
                        work.running = false
                        Task {
                            // Let the gallery's 350 ms change coalescing window elapse.
                            try? await Task.sleep(for: .seconds(1))
                            finished = true
                        }
                    }
                } else if finished {
                    Button("通知本机回执失效") {
                        work.galleryChanges.invalidate()
                        work.publishGalleryChanges()
                    }
                }
            } else if store.localReady {
                Button("开始只读预览") {
                    start = store.localGeneration
                    work.uploadedItemCount = 37 // A previous run's counter is unrelated to this preview.
                    work.running = true
                }
            }
        }
        .padding().background(.regularMaterial)
    }
}

private struct ReleaseSelectionFixture: View {
    @State private var selection = SpaceReleaseSelection()
    @State private var order = SpaceReleaseSort.largestFirst

    var body: some View {
        NavigationStack {
            SpaceReleaseListView(selection: selection, sort: $order, work: TransferAutomation.shared.work)
        }
        .task {
            let items: [(String, SpaceReleaseMediaKind, Int, TimeInterval)] = [
                ("视频样本", .video, 8, 2), ("实况样本", .livePhoto, 4, 3), ("照片样本", .photo, 1, 1)
            ]
            selection.refresh(items.map { name, kind, size, day in
                let date = Date(timeIntervalSince1970: day * 86400)
                let receipt = Receipt(id: name, label: name, parts: [], totalBytes: size * 1_000_000,
                                      reused: false, fromLocalCache: true, cleanupAllowedByAsset: false,
                                      backupVerified: false, serverEligible: false, syntheticOnly: true,
                                      ingestStatus: "pending", createdAt: date, isVideo: kind == .video, scope: "test")
                let record = CachedSyncRecord(modificationTime: 1, albumPaths: [], favorite: false,
                                              syncedAt: date, receipt: receipt)
                return SpaceReleaseCandidate(record: record, mediaKind: kind, duration: 10, favorite: false,
                                             createdAt: date, precheckVerified: false)
            })
        }
    }
}

// Restore an unconfirmed single save from the previous journal format. Do not
// grant photo-library access or allow this fixture to commit a system write.
private struct DownloadSafetyFixture: View {
    @State private var status = "正在检查"
    var body: some View {
        Text(status).accessibilityIdentifier("fixture.downloadSafety").task {
            let scope = UUID()
            let store = GalleryStore()
            let center = store.downloads
            defer { center.reset() }
            do {
                let photo = FixtureRequests.statusPhoto(missing: false, verified: true)
                let legacy = DownloadJob(id: UUID(), title: photo.filename, source: nil, filter: [:],
                                         total: 1, bytes: photo.fileSize, phase: .running)
                let dir = URL.applicationSupportDirectory.appending(path: "PhotoDownloads/\(scope)")
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                try JSONEncoder().encode([photo]).write(to: dir.appending(path: "\(legacy.id).json"))
                try JSONEncoder().encode([legacy]).write(to: dir.appending(path: "queue.json"))
                store.api = GalleryAPI(session: GallerySession(origin: URL(string: "https://synthetic.invalid")!,
                    displayName: "合成图库", cookie: "test=1", proof: "fixture", expires: .distantFuture, scope: scope))
                center.attach(store)
                center.resumeAll()
                center.set(legacy.id, phase: .waiting)
                guard center.jobs.first?.phase == .paused, center.jobs.first?.needsConfirmation == true else {
                    throw GalleryError.invalid
                }
                let first = try center.saveOffline(photo)
                do { try center.saveOffline(photo); throw GalleryError.invalid }
                catch DownloadConflict.duplicate {}
                guard center.jobs.count == 2, center.hasAlbum(photo.offlineSource) else { throw GalleryError.invalid }
                center.cancel(first)
                do { try await center.saveToSystemPhotos([photo]); throw GalleryError.invalid }
                catch DownloadConflict.duplicate {}
                guard center.jobs.count == 1, center.jobs.first?.needsConfirmation == true,
                      PHPhotoLibrary.authorizationStatus(for: .addOnly) == .notDetermined else { throw GalleryError.invalid }
                status = "旧任务待确认，两种保存分别去重，未请求相册权限"
            } catch { status = error.localizedDescription }
        }
    }
}

private struct FixtureBackup: View {
    @State private var status = ""
    @StateObject private var work = UploadModel()
    private let queue = IndexedUploadQueue([QueueState.waiting, .active, .paused, .failed].enumerated().flatMap { i, state in
        (0...i).map { j in
            QueueEntry(target: .init(id: "\(i)-\(j)", albumName: nil), label: "合成任务", state: state)
        }
    })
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
            BackupStatusGrid(counts: work.backupCounts) { state in
                status = "\(state.rawValue) · \(work.queue.count(state))"
            } showReceipts: { state in
                let filter = ReceiptFilter.forStage(state)
                let rows = work.results.filter { ReceiptFilter.forStage(.category($0)) == filter }
                status = "\(filter.rawValue) · \(rows.count)"
            }
            Text(status.isEmpty ? "合成清单" : status).accessibilityIdentifier("fixture.filtered")
        }.padding().onAppear {
            work.queue = queue
            work.results = Array(receipts.prefix(6))
            work.rebuildIndexes()
            for row in receipts {
                // Verification replaces cached rows rather than adding a second receipt.
                work.recordReceipt(row.cachedCopy())
                work.recordReceipt(row)
            }
        }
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
            else if args.contains("-SingleBackup") || args.contains("-ReceiptUnavailable") || args.contains("-ReceiverUnavailable") {
                StatusSheet(item: rows[0])
            } else if args.contains("-StatusDestinations") || args.contains("-StatusNetworkFailure") {
                let library = GalleryStore.shared
                let jobs = library.downloads.jobs
                StatusSheet(item: rows[0])
                    .overlay(alignment: .topLeading) {
                        let permission = PHPhotoLibrary.authorizationStatus(for: .addOnly) == .notDetermined
                        let done = jobs.filter { $0.phase == .finished && $0.offlinePhoto?.id == 1201 }.count
                        Text("jobs \(jobs.count) offline \(done) permission \(permission ? "untouched" : "changed")")
                            .font(.caption2).accessibilityIdentifier("fixture.destinations").allowsHitTesting(false)
                    }
            } else if args.contains("-HDRViewer") {
                hdrViewer
            } else if args.contains("-SwipeViewer") {
                // Exercise the custom (iOS 17 / Reduce Motion) path even on a newer simulator.
                if position == "closed" {
                    Text("已关闭灯箱")
                } else {
                    GalleryViewer(selection: .init(id: rows[0].id, items: Array(rows.prefix(3)), index: 0),
                                  closeWindow: { position = "closed" }, nativeZoomDismiss: false) { position = $0 }
                        .overlay(alignment: .topLeading) {
                            Text(position.isEmpty ? rows[0].id : position)
                                .accessibilityIdentifier("fixture.swipe").allowsHitTesting(false)
                        }
                }
            } else if args.contains("-LiveViewer") {
                GalleryViewer(selection: .init(id: rows[0].id, items: rows, index: 0),
                              closeWindow: { position = "closed" }) { position = $0 }
                    .overlay(alignment: .trailing) {
                        Text(position == "closed" ? position : String(liveRequests)).accessibilityIdentifier("fixture.liveRequests")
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
                    // After replacement, leave the viewer's full swipe surface
                    // available even when Dynamic Type expands this control.
                    if grid.items.first?.remote?.sourceVersion == rows.first?.remote?.sourceVersion {
                        Button("追加一页") {
                            grid = GridSnapshot(rows + [GalleryItem(local: nil, remote: FixtureRequests.photo(5))])
                        }
                    }
                } else {
                    Button("替换原件") {
                        var replaced = rows
                        replaced[0].remote?.sourceVersion = String(repeating: "b", count: 64)
                        Self.seedImages([replaced[0]])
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
        if args.contains("-SingleBackup") || args.contains("-ReceiptUnavailable") || args.contains("-ReceiverUnavailable") {
            var local = LocalPhoto(id: "fixture-only", date: base, modified: 32, video: false, live: false, duration: 0, favorite: false)
            if args.contains("-ReceiptUnavailable") {
                local.receiptIssue = .storage
                local.historicalReceipt = .verified
                local.checkedAt = base
            } else if args.contains("-ReceiverUnavailable") {
                let work = TransferAutomation.shared.work
                var photos = [local], keys = [String: LocalFingerprint]()
                _ = GalleryReceipts.read(scope: GalleryStore.transferScope(work), transfers: work.store,
                                         photos: &photos, offsets: [local.id: 0], keys: &keys) { _ in nil }
                local = photos[0]
            }
            rows = [GalleryItem(local: local)]
            return
        }
        let status = args.contains("-StatusDestinations") || args.contains("-StatusNetworkFailure")
        if status || args.contains("-LiveViewer") || args.contains("-HDRViewer") || args.contains("-NASTriage") || args.contains("-SearchDraft") || args.contains("-TriageResume") || args.contains("-Trip") || args.contains("-TripExcerpt") ||
            args.contains("-SlowDraft") || args.contains("-EmptyHandoff") || args.contains("-NoTriageCovers") {
            let account = UUID(uuidString: ProcessInfo.processInfo.environment["LUMINA_FIXTURE_SCOPE"]!)!
            GalleryStore.shared.api = GalleryAPI(session: GallerySession(origin: URL(string: "https://synthetic.invalid")!,
                displayName: "合成图库", cookie: "test=1", proof: "fixture", expires: .distantFuture, scope: account, role: "member"))
            if args.contains("-NoTriageCovers") {
                // Use a separate draft scope, no network and no preloaded covers.
                GalleryStore.shared.offline = true
                rows = (0..<4).map { Self.fixture($0, date: base) }
                return
            }
            if status {
                GalleryStore.shared.offline = true
                GalleryStore.shared.remote = (1...256).map(FixtureRequests.photo)
                GalleryStore.shared.downloads.attach(GalleryStore.shared)
                rows = [GalleryItem(local: nil, remote: FixtureRequests.statusPhoto(missing: true, verified: false))]
                return
            }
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
