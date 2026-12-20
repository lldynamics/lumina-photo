import SwiftUI
import Photos

// Size metadata is optional, even on iOS 27. Measure complete resource sets
// only, using the same Live Photo and image-pair policy as backup. No downloads.
actor OriginalStorage {
    static let shared = OriginalStorage()
    private var sizes = [String: (stamp: Double, bytes: Int64)]()

    func report(_ photos: [LocalPhoto], index: [String: PhotoInsight], threshold: Int64 = 500_000_000) throws -> LibraryReport {
        let measured = try measure(photos, index: index)
        return LibraryReport.local(measured, records: index, threshold: threshold, includePlaces: false)
    }

    func measure(_ photos: [LocalPhoto], index: [String: PhotoInsight]) throws -> [LocalPhoto] {
        var measured = photos
        if #available(iOS 27, *) {
            var retained = [String: (stamp: Double, bytes: Int64)]()
            var missing = [String: Int]()
            for i in photos.indices {
                let photo = photos[i]
                if let record = index[photo.id], record.modified == photo.modified, record.bytes > 0 { continue }
                guard photo.originalBytes == nil else { continue }
                if let stored = sizes[photo.id], stored.stamp == photo.modified {
                    retained[photo.id] = stored
                    measured[i].originalBytes = stored.bytes
                } else { missing[photo.id] = i }
            }
            let ids = Array(missing.keys)
            for offset in stride(from: 0, to: ids.count, by: 128) {
                try Task.checkCancellation()
                let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
                guard status == .authorized || status == .limited else { throw GalleryError.access }
                autoreleasepool {
                    let batch = Array(ids.dropFirst(offset).prefix(128))
                    let assets = PHAsset.fetchAssets(withLocalIdentifiers: batch, options: nil)
                    for n in 0..<assets.count {
                        let asset = assets.object(at: n)
                        guard !asset.isHidden, let i = missing[asset.localIdentifier],
                              asset.modificationDate?.timeIntervalSince1970 == photos[i].modified,
                              let (all, plan) = try? UploadModel.supportedResources(asset, requireExactCleanupPolicy: false) else { continue }
                        let values = plan.entries.compactMap { all[$0.index].dataSize }
                        guard values.count == plan.entries.count, values.allSatisfy({ $0 > 0 }) else { continue }
                        let bytes = Int64(values.reduce(0, +))
                        measured[i].originalBytes = bytes
                        if let stamp = photos[i].modified { retained[photos[i].id] = (stamp, bytes) }
                    }
                }
            }
            sizes = retained
        }
        try Task.checkCancellation()
        return measured
    }
}

struct PreviewStorage: View {
    @Environment(GalleryStore.self) private var store
    @State private var size: Int64?
    @State private var confirming = false
    @State private var notice: String?
    @State private var busy = false
    private func formatted(_ bytes: Int64) -> String { ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file) }
    var body: some View {
        Section {
            LabeledContent("预览缓存", value: size.map(formatted) ?? "统计中")
            Button("清理预览缓存") { confirming = true }.disabled(size == nil || size == 0 || busy)
            if let notice { Text(notice).foregroundStyle(.secondary) }
        } header: { Text("本机缓存") } footer: {
            Text("只移除当前 NAS 的预览图。离线相册、下载的原件和照片分析记录都会保留。")
        }
        .task(id: store.visibleScope) { await read() }
        .confirmationDialog("清理后需要联网重新加载预览。", isPresented: $confirming, titleVisibility: .visible) {
            Button("清理预览", role: .destructive) { Task { await read(clear: true) } }
        }
    }
    private func read(clear: Bool = false) async {
        guard let cache = store.cache else { return }
        busy = true
        defer { busy = false }
        do {
            if clear {
                let removed = try await cache.previews(clear: true)
                notice = "已清理 \(formatted(removed)) 预览图"
            }
            size = try await cache.previews()
        } catch { notice = "缓存操作失败，请重试。"; size = try? await cache.previews() }
    }
}

struct StorageLedger: View {
    @Environment(GalleryStore.self) private var store
    let nas: Bool
    @State private var report = LibraryReport()
    @State private var threshold: Int64 = 500_000_000
    @State private var large: AlbumLink?
    @State private var loading = true
    @State private var issue: String?
    @State private var type = ""
    private var months: [LibraryReport.Month] { report.months.filter { type.isEmpty || $0.type == type } }
    private func size(_ bytes: Int64) -> String { ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file) }

    private var total: String {
        if loading { return "统计中" }
        if months.isEmpty { return "暂无项目" }
        return months.contains { ($0.measured ?? $0.count) > 0 } ? size(months.reduce(0) { $0 + $1.bytes }) : "未测量"
    }
    var body: some View {
        List {
            Section {
                Picker("最小体积", selection: $threshold) {
                    ForEach([Int64(100_000_000), 500_000_000, 1_000_000_000, 5_000_000_000], id: \.self) { n in
                        Text(size(n)).tag(n)
                    }
                }
                if loading { ProgressView("正在统计原件大小…") }
                else if let large, nas || report.measured > 0 {
                    NavigationLink { AlbumPhotos(link: large) } label: {
                        Label("查看超大视频 · \(large.count) 段", systemImage: "film.stack")
                    }.disabled(large.count == 0)
                }
                if !nas {
                    let backupEndpoint = CredentialStore.loadEndpoint()
                    let backupToken = CredentialStore.loadToken()
                    if !backupEndpoint.isEmpty && !backupToken.isEmpty {
                        let mappedSize: SpaceReleaseSizeFilter =
                            threshold >= 1_000_000_000 ? .gb1 :
                            threshold >= 500_000_000 ? .mb500 : .mb100
                        NavigationLink {
                            PhotoSpaceView(
                                work: TransferAutomation.shared.work,
                                endpoint: backupEndpoint,
                                token: backupToken,
                                initialFilter: .largeVideosPreset(minBytes: mappedSize),
                                presetTitle: "释放超大视频"
                            )
                        } label: {
                            Label("释放已备份的超大视频（\(mappedSize.title)）", systemImage: "checkmark.shield")
                        }
                        .accessibilityIdentifier("ledger.releaseLargeVideos")
                    }
                }
                if let issue { Text(issue) }
            } header: { Text(nas ? "NAS 超大视频" : "本机超大视频") } footer: {
                if !nas && !loading && !store.local.isEmpty { Text("已测量 \(report.measured) / \(store.local.count) 项。尚未测量的原件不参与占用或超大视频判断。") }
            }
            if !nas && !store.canRead {
                Button("管理本机照片访问权限", systemImage: "photo.on.rectangle") { store.tab = .account }
            } else if !nas && !loading && report.measured < store.local.count {
                NavigationLink("分析更多本机原件") { InsightPanel() }
            }
            Section {
                Picker("类型", selection: $type) {
                    Text("全部").tag("")
                    Text("照片").tag("photo")
                    Text("视频").tag("video")
                }.pickerStyle(.segmented)
                LabeledContent("已知大小合计", value: total)
                let largest = max(1, months.map(\.bytes).max() ?? 0)
                ForEach(months) { bucket in
                    VStack(alignment: .leading, spacing: 7) {
                        HStack {
                            Label(bucket.month, systemImage: bucket.type == "video" ? "video" : "photo")
                            if let measured = bucket.measured, measured < bucket.count {
                                Text("已测 \(measured)/\(bucket.count) 项").font(.caption).foregroundStyle(.secondary)
                            } else { Text("\(bucket.count) 项").font(.caption).foregroundStyle(.secondary) }
                            Spacer()
                            Text(bucket.measured == 0 ? "未测量" : size(bucket.bytes)).monospacedDigit()
                        }
                        if bucket.bytes > 0 {
                            ProgressView(value: Double(bucket.bytes), total: Double(largest))
                                .tint(bucket.type == "video" ? .indigo : .teal)
                        }
                    }.padding(.vertical, 4)
                }
            } header: { Text("月份与类型") }
        }.navigationTitle("空间明细")
        .task(id: "\(threshold)-\(store.revision)-\(store.insights.revision)") { await load() }
        .refreshable { await load() }
    }
    private func load() async {
        loading = true
        issue = nil
        large = nil
        defer { if !Task.isCancelled { loading = false } }
        do {
            let summary: LibraryReport
            if nas {
                guard let api = store.api else { throw GalleryError.login }
                let filter = ["type": "video", "minFileSizeBytes": String(threshold)]
                let videos = try await api.selection(filter)
                try Task.checkCancellation()
                large = AlbumLink(id: "large.\(threshold)", title: "超大视频", count: videos.ids.count, symbol: "video", filter: filter)
                summary = try await api.get("mobile/overview")
            } else {
                summary = try await OriginalStorage.shared.report(store.local, index: store.insights.records, threshold: threshold)
                try Task.checkCancellation()
                let ids = summary.largeVideoIDs ?? []
                large = AlbumLink(id: "phone.large.\(threshold)", title: "超大视频", count: ids.count, symbol: "video", members: ids)
            }
            try Task.checkCancellation()
            report = summary
        } catch {
            if !Task.isCancelled {
                report = LibraryReport()
                issue = error.localizedDescription
                if nas, let scope = store.visibleScope { await store.handle(error, scope: scope) }
            }
        }
    }
}
