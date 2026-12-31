import Photos
import SwiftUI
import ImageIO

private actor CameraInventory {
    static let shared = CameraInventory()
    private var values = [String: (Double, String?)]()

    func camera(_ photo: LocalPhoto) async -> String? {
        guard !photo.video, !Task.isCancelled, let stamp = photo.modified else { return nil }
        if let cached = values[photo.id], cached.0 == stamp { return cached.1 }
        let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard status == .authorized || status == .limited,
              let asset = PHAsset.fetchAssets(withLocalIdentifiers: [photo.id], options: nil).firstObject,
              !asset.isHidden, asset.modificationDate?.timeIntervalSince1970 == stamp else { return nil }
        let options = PHContentEditingInputRequestOptions()
        options.isNetworkAccessAllowed = false
        let stream = AsyncStream<String> { continuation in
            let request = asset.requestContentEditingInput(with: options) { input, _ in
                if let url = input?.fullSizeImageURL {
                    let info = CaptureInfo(CGImageSourceCreateWithURL(url as CFURL, nil))
                    if let camera = info.camera?.trimmingCharacters(in: .whitespacesAndNewlines), !camera.isEmpty {
                        continuation.yield(camera)
                    }
                }
                continuation.finish()
            }
            continuation.onTermination = { @Sendable reason in
                if case .cancelled = reason { asset.cancelContentEditingInputRequest(request) }
            }
        }
        var model: String?
        for await value in stream { model = value; break }
        guard !Task.isCancelled else { return nil }
        if let model, !model.isEmpty { values[photo.id] = (stamp, model); return model }
        return nil
    }
}

struct YearInPhotos: View {
    @Environment(GalleryStore.self) private var store
    @State private var nas = false
    @State private var years = [String]()
    @State private var year = ""
    @State private var report = LibraryReport()
    @State private var places = [LibraryReport.Visit]()
    @State private var story: SmartStory?
    @State private var samples = [GalleryItem]()
    @State private var playing: SmartStory?
    @State private var movie: SmartStory?
    @State private var loading = false
    @State private var progress: String?
    @State private var issue: String?
    @State private var retry = 0
    private struct Schedule: Equatable {
        let source: OverviewSource
        let retry: Int
    }
    private struct Query: Equatable {
        let scope: Schedule?
        let year: String
    }
    private var schedule: Schedule { Schedule(source: OverviewSource(store, nas: nas), retry: retry) }
    @State private var loaded: Schedule?

    var body: some View {
        List {
            if store.canRead && (store.api != nil || nas) {
                Picker("来源", selection: $nas) {
                    Text("本机").tag(false)
                    Text("NAS").tag(true)
                }.pickerStyle(.segmented)
            }
            if loaded == schedule && !years.isEmpty {
                Picker("回顾年份", selection: $year) {
                    ForEach(years, id: \.self) { Text($0 + " 年").tag($0) }
                }
            }
            if loading || (loaded != schedule && issue == nil) { ProgressView("正在整理这一年…") }
            else if let issue {
                Text(issue)
                Button("重试") { retry += 1 }
            } else if year.isEmpty {
                ContentUnavailableView("还没有年度记录", systemImage: "calendar", description: Text("请允许照片访问，或连接 NAS。"))
            } else {
                if let story, !samples.isEmpty {
                    Section {
                        Button { playing = story } label: {
                            CoverArt(item: samples.first, title: "\(year) 年度精选", subtitle: "播放 \(samples.count) 张回忆",
                                     symbol: "calendar", ratio: 1.75, mosaic: Array(samples.prefix(3)))
                                .overlay(alignment: .topTrailing) {
                                    Image(systemName: "play.fill").foregroundStyle(.white).padding(12)
                                        .background(.black.opacity(0.45), in: Circle()).padding()
                                }
                        }.buttonStyle(.plain).listRowInsets(EdgeInsets())
                        Button("制作年度回忆视频", systemImage: "film.stack") { movie = story }
                    }
                }
                Section("这一年拍了什么") {
                    LabeledContent("照片", value: "\(report.photos) 张")
                    LabeledContent("视频", value: "\(report.videos) 段")
                    if let peak = report.topMonth {
                        LabeledContent("最常拍摄的月份", value: "\(peak.0) 月 · \(peak.1) 项")
                    }
                    NavigationLink {
                        AlbumPhotos(link: AlbumLink(id: "year.\(year)", title: "\(year) 年", count: report.photos + report.videos,
                            symbol: "calendar", filter: nas ? yearQuery : [:], subset: nas ? nil : .year(Int(year) ?? 0)))
                    } label: { Label("浏览全年照片与视频", systemImage: "photo.on.rectangle") }
                }
                Section("城市与目的地 · \(places.count)") {
                    ForEach(places.prefix(5)) { stop in
                        NavigationLink { AlbumPhotos(link: stop.link(year: year)) } label: {
                            LabeledContent(stop.city, value: "\(stop.count) 项")
                        }
                    }
                    if places.isEmpty { Text("未找到带城市名称的拍摄地点。").foregroundStyle(.secondary) }
                    NavigationLink("查看全年路线和足迹") { TravelAlbum(nas: nas, year: year) }
                }
                Section {
                    ForEach(report.devices.prefix(5)) { device in
                        LabeledContent(device.name, value: "\(device.count) 项")
                    }
                    if let progress { ProgressView(progress) }
                    else if report.devices.isEmpty { Text("没有可读的设备信息。").foregroundStyle(.secondary) }
                } header: { Text("常用拍摄设备") } footer: {
                    Text(nas ? "使用可访问的 NAS 全年统计。精选从各时段取样，覆盖最多 256 张候选照片。" :
                            "按可访问的照片统计。设备来自本机可读的照片元数据，不会下载 iCloud 原件。")
                }
            }
        }
        .navigationTitle("年度照片报告").navigationBarTitleDisplayMode(.inline)
        .onAppear { if !store.canRead && store.api != nil { nas = true } }
        .task(id: schedule) { await availableYears() }
        .task(id: Query(scope: loaded, year: year)) {
            if let loaded, loaded == schedule { await build(loaded) }
        }
        .onChange(of: store.status) { _, _ in playing = nil; movie = nil }
        .fullScreenCover(item: $playing) { StoryPlayer(story: $0, records: store.insights.records) }
        .sheet(item: $movie) { story in
            CustomStory(items: samples, title: story.title)
        }
    }

    private var yearQuery: [String: String] { ["dateFrom": year + "-01-01", "dateTo": year + "-12-31"] }

    private func availableYears() async {
        let request = schedule
        loaded = nil
        loading = true
        issue = nil
        report = LibraryReport()
        samples = []; places = []; story = nil
        playing = nil; movie = nil
        do {
            let values: [String]
            if nas {
                let summary: LibraryReport = try await request.source.online().get("mobile/overview")
                values = summary.years
            } else {
                values = await Task.detached { [photos = store.local] in
                    let calendar = Calendar(identifier: .gregorian)
                    return Set(photos.lazy.filter { $0.date != .distantPast }.map {
                        String(calendar.component(.year, from: $0.date))
                    }).sorted(by: >)
                }.value
            }
            try Task.checkCancellation()
            guard request == schedule else { return }
            years = values
            if !values.contains(year) { year = values.first ?? "" }
            loaded = request
        } catch {
            guard !Task.isCancelled, request == schedule else { return }
            years = []
            year = ""
            loading = false
            issue = request.source.offline ? "NAS 离线，请连接后重试。" : error.localizedDescription
            if let api = request.source.access, !request.source.offline { await store.handle(error, scope: api.session.scope) }
        }
    }

    private func build(_ request: Schedule) async {
        let chosenYear = year
        progress = nil
        guard let value = Int(year) else { loading = false; return }
        loading = true
        issue = nil
        story = nil
        samples = []
        let candidates: [GalleryItem]
        let local: [LocalPhoto]
        do {
            let summary: LibraryReport
            if nas {
                let api = try request.source.online()
                local = []
                summary = try await api.get("mobile/overview", ["year": year])
                guard request == schedule, year == chosenYear, !Task.isCancelled else { return }
                var filter = yearQuery
                filter["type"] = "photo"
                let all = try await api.selection(filter).ids
                guard request == schedule, year == chosenYear, !Task.isCancelled else { return }
                let ids = all.count <= 256 ? all : (0..<256).map { all[$0 * (all.count - 1) / 255] }
                let batch = try await api.items(GalleryPage(ids: ids, filter: filter))
                candidates = batch.filter { $0.isMissing != true && $0.isScreenshot != true && $0.deletedAt == nil && $0.estimatedDate == nil }
                    .map { GalleryItem(local: nil, remote: $0) }
            } else {
                (local, summary, candidates) = await Task.detached(priority: .userInitiated) { [photos = store.local] in
                    let calendar = Calendar(identifier: .gregorian)
                    let chosen = photos.filter { $0.date != .distantPast && calendar.component(.year, from: $0.date) == value }
                    let stills = chosen.filter { !$0.screenshot && !$0.video }.map { GalleryItem(local: $0) }
                    return (chosen, LibraryReport.local(chosen, records: [:]), stills)
                }.value
            }
            try Task.checkCancellation()
            let story = SmartStory(id: "report." + year, title: "\(year) 年度回忆", subtitle: "年度精选", items: candidates)
            let selected = await Task.detached { [records = store.insights.records] in story.selected(records: records) }.value
            try Task.checkCancellation()
            guard request == schedule, year == chosenYear else { return }
            self.story = story
            samples = selected
            report = summary
            places = summary.cities().filter(\.named)
            loading = false
            if nas { return }
            var cameras = [String: Int]()
            for (i, photo) in local.enumerated() {
                try Task.checkCancellation()
                if i.isMultiple(of: 20) { progress = "读取设备 \(i + 1) / \(local.count)" }
                if let name = await CameraInventory.shared.camera(photo) { cameras[name, default: 0] += 1 }
            }
            try Task.checkCancellation()
            guard request == schedule, year == chosenYear else { return }
            report.devices = cameras.map { .init(name: $0.key, count: $0.value) }
                .sorted { $0.count == $1.count ? $0.name < $1.name : $0.count > $1.count }
            progress = nil
        } catch {
            guard !Task.isCancelled, request == schedule, year == chosenYear else { return }
            loading = false
            issue = error.localizedDescription
            if let api = request.source.access { await store.handle(error, scope: api.session.scope) }
        }
    }
}
