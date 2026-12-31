import MapKit
import SwiftUI

// A relock changes the visible collection even if the selected NAS and year don't change.
struct OverviewSource: Equatable {
    let nas: Bool
    let revision: Int
    let access: GalleryAPI?
    let offline: Bool

    @MainActor init(_ store: GalleryStore, nas: Bool) {
        self.nas = nas
        revision = store.revision
        access = nas ? store.api : nil
        offline = nas && store.offline
    }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.nas == rhs.nas && lhs.revision == rhs.revision && lhs.offline == rhs.offline &&
            (lhs.access?.matchesAccess(rhs.access) ?? (rhs.access == nil))
    }

    func online() throws -> GalleryAPI {
        guard let access else { throw GalleryError.login }
        guard !access.session.isLocked else { throw GalleryError.expired }
        guard !offline else { throw URLError(.notConnectedToInternet) }
        return access
    }
}

struct TravelAlbum: View {
    @Environment(GalleryStore.self) private var store
    @State var nas: Bool
    @State var year = ""
    @State private var report = LibraryReport()
    @State private var mode = 0
    @State private var cities = [LibraryReport.Visit]()
    @State private var stops = [LibraryReport.Visit]()
    @State private var region = ""
    @State private var issue: String?
    @State private var loading = false
    private var regions: [String] { Set(cities.map(\.region)).sorted() }
    private var active: [LibraryReport.Visit] { region.isEmpty ? stops : stops.filter { $0.region == region } }
    private var scope: String? { year.isEmpty ? nil : year }
    private var source: OverviewSource { OverviewSource(store, nas: nas) }
    @State private var request = UUID()

    var body: some View {
        List {
            if !loading && issue == nil {
                TripDraftSection(preset: .footprint(year: year, region: region, visits: stops))
            }
            if store.canRead && (store.api != nil || nas) {
                Picker("来源", selection: $nas) {
                    Text("本机").tag(false)
                    Text("NAS").tag(true)
                }.pickerStyle(.segmented)
            }
            if loading { ProgressView("正在汇总拍摄地点…") }
            else if let issue { Text(issue) }
            else if stops.isEmpty && year.isEmpty {
                ContentUnavailableView("暂无拍摄足迹", systemImage: "map",
                    description: Text("带拍摄位置的照片会按日期和地区汇总。"))
            } else {
                Section {
                    HStack {
                        metric(cities.filter(\.named).count, "城市与目的地")
                        Divider()
                        metric(Set(stops.map(\.day)).count, "拍摄日")
                        Divider()
                        metric(stops.reduce(0) { $0 + $1.count }, "项")
                    }
                    Picker("年份", selection: $year) {
                        Text("全部年份").tag("")
                        ForEach(report.years, id: \.self) { Text($0).tag($0) }
                    }
                    Picker("地区", selection: $region) {
                        Text("全部地区").tag("")
                        ForEach(regions, id: \.self) { Text($0).tag($0) }
                    }
                } footer: {
                    Text(nas ? "按 NAS 图库中的地点名称统计。" : "按离线城市表估算。未匹配的地点显示约略坐标，不计入城市数。")
                }
                Picker("浏览方式", selection: $mode) {
                    Text("城市").tag(0)
                    Text("路线").tag(1)
                    Text("时间轴").tag(2)
                }.pickerStyle(.segmented).listRowBackground(Color.clear).listRowInsets(EdgeInsets())
                if mode == 0 {
                    let places = cities.filter { region.isEmpty || $0.region == region }
                    Section("按拍摄数量") {
                        ForEach(places) { stop in
                            NavigationLink { AlbumPhotos(link: stop.link(year: scope)) } label: {
                                VStack(alignment: .leading, spacing: 8) {
                                    LabeledContent(stop.city, value: "\(stop.count) 项")
                                    ProgressView(value: Double(stop.count), total: Double(max(1, places.first?.count ?? 1)))
                                        .tint(.teal)
                                }.padding(.vertical, 4)
                            }
                        }
                    }
                } else {
                    if mode == 1 {
                        Section {
                            TravelPath(stops: active).id("\(year)-\(region)-\(nas)-\(store.revision)")
                        } footer: {
                            Text("连线按每日各地首次拍摄时间排列，仅表示拍摄点的先后顺序。")
                        }.listRowInsets(EdgeInsets())
                    }
                    Section(mode == 1 ? "从最早的足迹开始" : "最近的足迹") {
                        ForEach(mode == 1 ? active : Array(active.reversed())) { stop in
                            NavigationLink { AlbumPhotos(link: stop.link(exactDay: true)) } label: {
                                HStack {
                                    Image(systemName: "mappin.and.ellipse").foregroundStyle(.teal)
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(stop.city).font(.headline)
                                        Text(stop.day.contains("~") ? WallDate.title(stop.day) : stop.day).font(.caption).foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    Text("\(stop.count) 项").foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }
            }
        }
        .navigationTitle("旅行足迹")
        .onAppear { if store.api != nil && !store.canRead { nas = true } }
        .task(id: source) { await update() }
        .onChange(of: year) { _, _ in selectYear() }
        .refreshable { await update() }
    }

    private func metric(_ value: Int, _ text: String) -> some View {
        VStack(spacing: 4) {
            Text("\(value)").font(.title2.bold()).monospacedDigit().minimumScaleFactor(0.65).lineLimit(1)
            Text(text).font(.caption).foregroundStyle(.secondary)
        }.frame(maxWidth: .infinity)
    }

    private func selectYear() {
        region = ""
        stops = report.visits.filter { year.isEmpty || $0.includes(year: year) }
        cities = report.cities(in: scope)
    }

    private func update() async {
        let origin = source, ticket = UUID()
        request = ticket
        loading = true
        issue = nil
        defer { if !Task.isCancelled && request == ticket { loading = false } }
        do {
            let next: LibraryReport
            if nas { next = try await origin.online().get("mobile/overview") }
            else { next = await Task.detached(priority: .utility) { [local = store.local] in
                LibraryReport.local(local, records: [:])
            }.value }
            try Task.checkCancellation()
            guard request == ticket, origin == source else { return }
            report = next
            if !next.years.contains(year) { year = "" }
            selectYear()
        } catch {
            guard !Task.isCancelled, request == ticket, origin == source else { return }
            report = LibraryReport()
            stops = []; cities = []
            issue = origin.offline ? "NAS 离线，请连接后重试。" : error.localizedDescription
            if let api = origin.access, !origin.offline { await store.handle(error, scope: api.session.scope) }
        }
    }
}

private struct TravelPath: View {
    let stops: [LibraryReport.Visit]
    var body: some View {
        let points = stops.compactMap { stop -> CLLocationCoordinate2D? in
            guard let lat = stop.latitude, let lng = stop.longitude, abs(lat) <= 90, abs(lng) <= 180 else { return nil }
            return CLLocationCoordinate2D(latitude: lat, longitude: lng)
        }
        if let first = points.first {
            Map {
                if points.count > 1 {
                    MapPolyline(coordinates: points, contourStyle: .geodesic)
                        .stroke(.teal, style: StrokeStyle(lineWidth: 3, lineCap: .round, lineJoin: .round))
                }
                Marker("起点", systemImage: "flag", coordinate: first).tint(.teal)
                if let end = points.last, points.count > 1 {
                    Marker("终点", systemImage: "flag.checkered", coordinate: end).tint(.orange)
                }
            }.mapStyle(.standard(elevation: .flat)).frame(height: 270)
        } else { Text("这些地点没有可显示的经纬度。").padding() }
    }
}
