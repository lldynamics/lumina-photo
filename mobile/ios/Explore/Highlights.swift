import MapKit
import SwiftUI

struct PlaceLabel: View {
    let lat: Double
    let lng: Double
    let title: String?
    @AppStorage("map.resolve") private var resolve = false
    @State private var resolved: String?
    var body: some View {
        let coordinates = String(format: "%.3f°, %.3f°", lat, lng)
        Text(title ?? resolved ?? coordinates)
            .task(id: "\(coordinates)-\(resolve)") {
                resolved = nil
                guard resolve, title == nil else { return }
                do {
                    try await Task.sleep(for: .milliseconds(350))
                    let point = CLLocation(latitude: lat, longitude: lng)
                    let marks = try await CLGeocoder().reverseGeocodeLocation(point, preferredLocale: .current)
                    guard let mark = marks.first, !Task.isCancelled else { return }
                    var fields = [String]()
                    for child in [mark.locality ?? mark.administrativeArea, mark.areasOfInterest?.first ?? mark.name]
                        .compactMap({ $0 })
                    {
                        if !fields.contains(child) { fields.append(child) }
                    }
                    if !fields.isEmpty { resolved = fields.joined(separator: " · ") }
                } catch {
                    #if DEBUG
                    if !Task.isCancelled { debugPrint("PlaceLabel reverse geocoding unavailable") }
                    #endif
                }
            }
    }
}

struct PlacePreview: View {
    let lat: Double
    let lng: Double
    let title: String?
    var body: some View {
        let center = CLLocationCoordinate2D(latitude: lat, longitude: lng)
        Map(
            initialPosition: .region(MKCoordinateRegion(center: center, latitudinalMeters: 3800, longitudinalMeters: 3800)),
            interactionModes: [.zoom, .pan]
        ) {
            Marker(title ?? "拍摄地点", coordinate: center)
        }.frame(height: 170).clipShape(.rect(cornerRadius: 15))
        PlaceLabel(lat: lat, lng: lng, title: title)
    }
}

struct Footprint: View {
    @Environment(GalleryStore.self) private var store
    let places: [MapPin]
    private var region: MKMapRect {
        var rect = MKMapRect.null
        for place in places.prefix(12) {
            let point = MKMapPoint(CLLocationCoordinate2D(latitude: place.lat, longitude: place.lng))
            rect = rect.union(MKMapRect(x: point.x - 6000, y: point.y - 6000, width: 12000, height: 12000))
        }
        return rect.insetBy(dx: -rect.width * 0.3, dy: -rect.height * 0.55)
    }
    private func anchor(for pin: MapPin) -> UnitPoint {
        let point = MKMapPoint(CLLocationCoordinate2D(latitude: pin.lat, longitude: pin.lng))
        let bounds = region
        return UnitPoint(
            x: min(0.95, max(0.05, 0.5 + (point.x - bounds.midX) * 2 / bounds.width)),
            y: min(0.95, max(0.05, 0.5 + (point.y - bounds.midY) * 2 / bounds.height))
        )
    }

    let show: () -> Void
    var body: some View {
        Button(action: show) {
            Map(initialPosition: .rect(region), interactionModes: []) {
                ForEach(places.prefix(12)) { pin in
                    Annotation(
                        "\(pin.album.count) 项", coordinate: CLLocationCoordinate2D(latitude: pin.lat, longitude: pin.lng),
                        anchor: anchor(for: pin)
                    ) {
                        if let cover = pin.cover {
                            GalleryImage(item: cover).environment(store).frame(width: 36, height: 36)
                                .clipShape(.rect(cornerRadius: 8))
                                .overlay { RoundedRectangle(cornerRadius: 8).stroke(.white, lineWidth: 2) }
                                .shadow(radius: 3)
                        }
                    }.annotationTitles(.hidden)
                }
            }.allowsHitTesting(false).frame(height: 175)
                .overlay(alignment: .topLeading) {
                    Label("我的足迹", systemImage: "map.fill").font(.subheadline.bold()).padding(9)
                        .background(.regularMaterial, in: Capsule()).padding(10)
                }.clipShape(.rect(cornerRadius: 18))
        }.buttonStyle(.plain).accessibilityLabel("查看足迹地图")
    }
}

struct PortraitStrip: View {
    @Environment(GalleryStore.self) private var store
    private var pets: [TopicAlbum] { store.intelligence.topics.filter { $0.topic == .pets } }
    var body: some View {
        if !pets.isEmpty || !store.discovery.people.isEmpty {
            Text("人物与宠物").font(.title2.bold())
            ScrollView(.horizontal) {
                LazyHStack(alignment: .top, spacing: 12) {
                    ForEach(pets) { album in
                        NavigationLink {
                            AlbumPhotos(link: album.link)
                        } label: {
                            VStack {
                                GalleryImage(item: album.cover).frame(width: 82, height: 82).clipShape(Circle())
                                Text("宠物").font(.subheadline)
                            }
                        }.buttonStyle(.plain)
                    }
                    ForEach(store.discovery.people) { AlbumCard($0, scope: store.visibleScope, portrait: true) }
                }
            }.scrollIndicators(.hidden)
        }
    }
}
