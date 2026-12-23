import SwiftUI
import MapKit

/// NAS wall rows carry a place name only. Fetch coordinates just for the
/// selected day's first located photo, never for all visible headers.
struct DayPhotoMap: View {
    let target: TimelineDay.MapTarget
    @Environment(GalleryStore.self) private var store
    @State private var requestedAccess: GalleryAPI?
    @State private var point: CLLocationCoordinate2D?
    @State private var issue: String?
    @State private var retry = 0

    private struct Location: Decodable {
        let gpsLat: Double?
        let gpsLng: Double?
    }

    var body: some View {
        switch target {
        case .phone(let lat, let lng):
            PhotoMap(center: .init(latitude: lat, longitude: lng))
        case .nas(let id):
            Group {
                if let requestedAccess, !requestedAccess.matchesAccess(store.api) {
                    ContentUnavailableView("访问权限已改变", systemImage: "lock", description: Text("请返回照片墙重新选择地点。"))
                } else if let point {
                    PhotoMap(center: point, nas: true)
                } else if let issue {
                    ContentUnavailableView {
                        Label("无法定位拍摄地点", systemImage: "mappin.slash")
                    } description: { Text(issue) } actions: {
                        Button("重试") { retry += 1 }
                    }
                } else {
                    ProgressView("正在读取拍摄位置…")
                }
            }
            .task(id: retry) {
                if let requestedAccess, !requestedAccess.matchesAccess(store.api) { return }
                issue = nil
                guard let api = store.api, !store.offline else {
                    issue = "请连接 NAS 后重试。"
                    return
                }
                requestedAccess = api
                do {
                    let value: Location = try await api.get("media/\(id)")
                    guard !Task.isCancelled, api.matchesAccess(store.api) else { return }
                    guard let lat = value.gpsLat, let lng = value.gpsLng,
                          MapBounds.world.contains(lat, lng) else {
                        issue = "这张照片没有可用的坐标。"
                        return
                    }
                    point = .init(latitude: lat, longitude: lng)
                } catch {
                    guard !Task.isCancelled, api.matchesAccess(store.api) else { return }
                    issue = error.localizedDescription
                    await store.handle(error, scope: api.session.scope)
                }
            }
        }
    }
}

struct PhotoMap: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.horizontalSizeClass) private var size
    @State private var position: MapCameraPosition = .region(MKCoordinateRegion(
        center: CLLocationCoordinate2D(latitude: 21, longitude: 0),
        span: MKCoordinateSpan(latitudeDelta: 154, longitudeDelta: 355)))
    @State private var bounds = MapBounds.world
    @State private var zoom = 1
    @AppStorage("map.resolve") private var resolve = false
    @State private var nas = false
    @State private var fitted = false
    @State private var result = MapResult()
    @State private var selected: MapPin?
    @State private var loading = true
    @State private var error: String?
    @State private var retry = 0

    init(center: CLLocationCoordinate2D? = nil, nas: Bool = false) {
        _nas = State(initialValue: nas)
        if let center {
            let span = 0.08
            _position = State(initialValue: .region(.init(center: center, span: .init(latitudeDelta: span, longitudeDelta: span))))
            _bounds = State(initialValue: .viewport(lat: center.latitude, lng: center.longitude, height: span, width: span))
            _zoom = State(initialValue: 13)
            _fitted = State(initialValue: true)
        }
    }

    private struct Query: Equatable {
        let nas: Bool
        let bounds: MapBounds
        let zoom, revision, retry: Int
    }

    var body: some View {
        VStack(spacing: 0) {
            if store.api != nil && store.canRead {
                Picker("地图来源", selection: $nas) {
                    Text("本机").tag(false)
                    Text("NAS").tag(true)
                }.pickerStyle(.segmented).padding(.horizontal).padding(.vertical, 8)
            }
            NavigationLink {
                TravelAlbum(nas: nas)
            } label: {
                HStack {
                    Label("旅行足迹", systemImage: "point.topleft.down.to.point.bottomright.curvepath")
                        .font(.subheadline.bold())
                    Spacer()
                    Text("城市、路线与时间轴").font(.footnote).foregroundStyle(.secondary)
                    Image(systemName: "chevron.right").font(.caption)
                }.padding(.horizontal).frame(minHeight: 44)
            }
            if size == .regular {
                HStack(spacing: 0) { map; places.frame(width: 270) }
            } else {
                GeometryReader { proxy in
                    VStack(spacing: 0) {
                        map.frame(height: max(145, proxy.size.height * 0.59))
                        places
                    }
                }
            }
        }
        .navigationTitle("地图相册").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Toggle("通过 Apple 查询地点名称",isOn:$resolve)
                    Text("开启后会向 Apple 发送可见地点的坐标，查询城市和景点。")
                } label: { Label("地点名称",systemImage:"mappin.and.ellipse") }
                Button("世界地图", systemImage: "globe") {
                    position = .region(MKCoordinateRegion(center: CLLocationCoordinate2D(latitude: 21, longitude: 0),
                                                          span: MKCoordinateSpan(latitudeDelta: 154, longitudeDelta: 355)))
                }
            }
        }
        .onChange(of: store.canRead, initial: true) { _, allowed in if !allowed && store.api != nil { nas = true } }
        .onChange(of: nas) { _, _ in fitted = false; result = MapResult() }
        .task(id: Query(nas: nas, bounds: bounds, zoom: zoom, revision: store.revision, retry: retry)) { await update() }
        .navigationDestination(isPresented: Binding(get: { selected != nil }, set: { if !$0 { selected = nil } })) {
            if let selected { AlbumPhotos(link: selected.album) }
        }
    }

    private var map: some View {
        Map(position: $position, interactionModes: [.pan, .zoom]) {
            ForEach(result.pins) { pin in
                Annotation(pin.album.title, coordinate: CLLocationCoordinate2D(latitude: pin.lat, longitude: pin.lng)) {
                    Button { selected = pin } label: {
                        ZStack(alignment: .bottomTrailing) {
                            Group {
                                // MapKit hosts annotations outside the navigation environment.
                                if let photo = pin.cover { GalleryImage(item: photo).environment(store) }
                                else { Color.teal.overlay { Image(systemName: "photo.stack").foregroundStyle(.white) } }
                            }.frame(width: 43, height: 43).clipShape(RoundedRectangle(cornerRadius: 10))
                                .overlay { RoundedRectangle(cornerRadius: 10).stroke(.white, lineWidth: 2) }
                            Text("\(pin.album.count)").font(.caption2.bold()).foregroundStyle(.white)
                                .padding(.horizontal, 6).padding(.vertical, 2).background(.black.opacity(0.83), in: Capsule())
                                .offset(x: 5, y: 6)
                        }.shadow(radius: 2)
                    }
                    .accessibilityLabel("\(pin.album.title)，\(pin.album.count) 项")
                }.annotationTitles(.hidden)
            }
        }
        .mapStyle(.standard(elevation: .flat, pointsOfInterest: .excludingAll))
        .onMapCameraChange(frequency: .onEnd) { context in
            if position.positionedByUser { fitted = true }
            let center = context.region.center, span = context.region.span
            bounds = MapBounds.viewport(lat: center.latitude, lng: center.longitude, height: span.latitudeDelta, width: span.longitudeDelta)
            zoom = max(1, min(18, Int(log2(360 / max(0.001, span.longitudeDelta)).rounded()) + 1))
        }
        .overlay(alignment: .topTrailing) {
            if loading { ProgressView().padding(10).background(.regularMaterial, in: Circle()).padding(10) }
        }
    }

    private var places: some View {
        List {
            if !store.canRead && store.api == nil {
                ExploreAccessPrompt(message: "允许访问照片或连接 NAS，即可查看拍摄地点。无需开启实时定位。")
            } else if let error {
                Text(error)
                Button("重试") { retry += 1 }
            } else if !loading && result.pins.isEmpty {
                ContentUnavailableView("此区域暂无带位置的照片", systemImage: "mappin.slash", description: Text("缩小地图或移动到其他区域。"))
            } else {
                Section {
                    ForEach(result.pins) { pin in
                        HStack(spacing: 10) {
                            Button { selected = pin } label: {
                                HStack {
                                    if let photo = pin.cover {
                                        GalleryImage(item: photo).frame(width: 46, height: 46).clipShape(RoundedRectangle(cornerRadius: 9))
                                    }
                                    VStack(alignment: .leading, spacing: 4) {
                                        PlaceLabel(lat:pin.lat,lng:pin.lng,title:pin.album.title == "附近拍摄" ? nil : pin.album.title).font(.subheadline.bold())
                                        if let photo = pin.cover { Text(photo.date.wallLabel(.day)).font(.caption).foregroundStyle(.secondary) }
                                    }
                                    Spacer()
                                    Text("\(pin.album.count) 项").font(.caption)
                                }.contentShape(Rectangle())
                            }.buttonStyle(.plain)
                            Button {
                                let span = max(0.005, 24 / pow(2.0, Double(zoom)))
                                position = .region(MKCoordinateRegion(center: CLLocationCoordinate2D(latitude: pin.lat, longitude: pin.lng),
                                                                      span: MKCoordinateSpan(latitudeDelta: span, longitudeDelta: span)))
                            } label: {
                                Image(systemName: "plus.magnifyingglass")
                                    .frame(width: 44, height: 44)
                                    .contentShape(Rectangle())
                            }.buttonStyle(.borderless).accessibilityLabel("放大此处")
                        }
                    }
                } header: { Text("当前区域 · \(result.total) 项") }
                footer: { Text("点封面浏览照片，放大地图可细分地点。仅使用照片中的拍摄位置。") }
            }
        }.listStyle(.plain)
    }

    private func update() async {
        let bounds = fitted ? bounds : MapBounds.world, zoom = zoom
        loading = true
        error = nil
        defer { if !Task.isCancelled { loading = false } }
        do {
            try await Task.sleep(for: .milliseconds(160))
            if nas {
                guard let api = store.api, !store.offline else { throw GalleryError.unavailable(503) }
                var query = bounds.query
                query["zoom"] = String(zoom)
                let response: RemoteClusters = try await api.get("timeline/locations/clusters", query)
                try Task.checkCancellation()
                guard store.visibleScope == api.session.scope else { return }
                result = response.result(in: bounds)
            } else {
                let next = await Task.detached { [local = store.local] in MapResult.local(local, bounds: bounds, zoom: zoom) }.value
                try Task.checkCancellation()
                result = next
            }
            if !fitted && !result.pins.isEmpty {
                fitted = true
                let locations = result.pins.map { MKMapPoint(CLLocationCoordinate2D(latitude: $0.lat, longitude: $0.lng)) }
                var rect = MKMapRect.null
                for point in locations {
                    rect = rect.union(MKMapRect(x: point.x - 1000, y: point.y - 1000, width: 2000, height: 2000))
                }
                position = .rect(rect.insetBy(dx: -rect.width * 0.2, dy: -rect.height * 0.2))
            }
        } catch {
            guard !Task.isCancelled else { return }
            result = MapResult()
            self.error = error.localizedDescription
            if let api = store.api { await store.handle(error, scope: api.session.scope) }
        }
    }
}
