import Photos
import SwiftUI

struct MonthStop: Identifiable, Sendable {
    let id: String
    let photo: GalleryItem?
    let remoteID: Int?
    static func stops(_ rows: [GalleryItem], remote: [String: Int]) -> [Self] {
        var previews = [String: GalleryItem]()
        let cal = Calendar(identifier: .gregorian)
        var last: DateInterval?
        for row in rows where row.date != .distantPast {
            if let last, row.date >= last.start && row.date < last.end { continue }
            last = cal.dateInterval(of: .month, for: row.date)
            let parts = cal.dateComponents([.year, .month], from: row.date)
            let key = String(format: "%04d-%02d", parts.year ?? 0, parts.month ?? 0)
            if previews[key] == nil { previews[key] = row }
        }
        return Set(previews.keys).union(remote.keys.filter { $0.count == 7 }).sorted(by: >).map {
            Self(id: $0, photo: previews[$0], remoteID: remote[$0])
        }
    }
}

struct DateScrubber: View {
    @Environment(GalleryStore.self) private var store
    let stops: [MonthStop]
    let go: (MonthStop) -> Void
    @State private var hovered: MonthStop?
    @State private var preview: GalleryItem?
    @State private var list = false

    var body: some View {
        GeometryReader { geo in
            VStack(spacing: 5) {
                Image(systemName: "calendar").font(.caption)
                ForEach(0..<min(16, stops.count), id: \.self) { _ in
                    Capsule().frame(width: 8, height: 2)
                }
            }
            .padding(8).background(.regularMaterial, in: Capsule())
            .frame(maxWidth: .infinity, maxHeight: .infinity).contentShape(Rectangle())
            .onTapGesture { list = true }
            .gesture(
                DragGesture(minimumDistance: 4).onChanged { value in
                    let fraction = (value.location.y - 10) / max(1, geo.size.height - 20)
                    let i = min(stops.count - 1, max(0, Int(fraction * CGFloat(stops.count))))
                    if stops.indices.contains(i), hovered?.id != stops[i].id {
                        hovered = stops[i]
                        preview = nil
                        if stops[i].remoteID == nil { go(stops[i]) }
                    }
                }.onEnded { _ in
                    if let hovered { go(hovered) }
                    hovered = nil
                }
            )
            .overlay(alignment: .trailing) {
                if let hovered {
                    VStack(spacing: 6) {
                        if let item = hovered.photo ?? preview {
                            GalleryImage(item: item).frame(width: 105, height: 80).clipShape(.rect(cornerRadius: 10))
                        }
                        Text(hovered.id).font(.headline.monospacedDigit()).fixedSize()
                    }.padding(9).background(.regularMaterial, in: .rect(cornerRadius: 16)).offset(x: -48)
                        .allowsHitTesting(false)
                }
            }
            .task(id: hovered?.id) {
                guard let hovered, hovered.photo == nil, let id = hovered.remoteID, let api = store.api else { return }
                do {
                    try await Task.sleep(for: .milliseconds(110))
                    let item = try await api.items(GalleryPage(ids: [id], filter: [:])).first
                    if !Task.isCancelled, let item { preview = GalleryItem(local: nil, remote: item) }
                } catch {
                    #if DEBUG
                    if !Task.isCancelled { debugPrint("Timeline preview unavailable") }
                    #endif
                }
            }
            .accessibilityLabel("跳转到年月").accessibilityAddTraits(.isButton)
            .accessibilityAction { list = true }
        }
        .sensoryFeedback(.selection, trigger: hovered?.id)
        .sheet(isPresented: $list) {
            NavigationStack {
                List(stops) { stop in
                    Button {
                        list = false
                        go(stop)
                    } label: {
                        HStack {
                            Text(stop.id)
                            Spacer()
                            if stop.remoteID != nil { Image(systemName: "externaldrive") }
                        }
                    }
                }.navigationTitle("跳转到月份")
                    .toolbar { Button("取消") { list = false } }
            }.presentationDetents([.medium, .large])
        }
    }
}

struct TileFrames: PreferenceKey {
    static let defaultValue = [String: CGRect]()
    static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) {
        value.merge(nextValue()) { _, new in new }
    }
}

struct PhotoCompare: View {
    @Environment(\.dismiss) private var dismiss
    let photos: [GalleryItem]
    @State private var zoom = ZoomGroup()
    @State private var linked = true
    private func compare(_ item: GalleryItem, index: Int) -> some View {
        GalleryImage(item: item, large: true, zoomGroup: linked ? zoom : nil)
            .id(item.id)
            .overlay(alignment: .bottom) {
                Text("\(index + 1) · " + item.date.wallLabel(.day))
                    .font(.caption).padding(7).background(.ultraThinMaterial, in: Capsule()).padding(8)
                    .allowsHitTesting(false)
            }
            .accessibilityIdentifier("compare.photo.\(index)")
    }
    var body: some View {
        NavigationStack {
            GeometryReader { geo in
                let four = photos.count == 4
                let columns = four || geo.size.width > 600 || geo.size.width > geo.size.height ? 2 : 1
                let rows = (photos.count + columns - 1) / columns
                let width = max(1, (geo.size.width - CGFloat(columns - 1) * 2) / CGFloat(columns))
                let height = max(1, (geo.size.height - CGFloat(rows - 1) * 2) / CGFloat(max(1,rows)))
                VStack(spacing: 2) {
                    ForEach(0..<rows, id: \.self) { row in
                        HStack(spacing: 2) {
                            ForEach(0..<columns, id: \.self) { column in
                                let i = row * columns + column
                                if photos.indices.contains(i) {
                                    compare(photos[i], index: i).frame(width: width, height: height).clipped()
                                }
                            }
                        }
                    }
                }
            }.background(.black).navigationTitle("照片对比").navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button(linked ? "取消联动" : "同步缩放", systemImage: linked ? "link" : "link.badge.plus") {
                            linked.toggle()
                            if linked { zoom.reset() }
                        }.accessibilityLabel(linked ? "取消联动" : "同步缩放")
                            .accessibilityValue(linked ? "已联动" : "独立")
                            .accessibilityIdentifier("compare.sync").keyboardShortcut("l")
                    }
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        Button("复位", systemImage: "arrow.counterclockwise") { zoom.reset() }.disabled(!linked)
                        Button("完成") { dismiss() }
                    }
                }
        }.preferredColorScheme(.dark).tint(Color(red: 0.29, green: 0.85, blue: 0.8))
    }
}

extension GalleryItem {
    var aspect: CGFloat {
        if let local { return max(0.1, local.aspect) }
        guard let w = remote?.width, let h = remote?.height, w > 0 && h > 0 else { return 1 }
        return CGFloat(w) / CGFloat(h)
    }
}

struct PhotoDrag: ViewModifier {
    @Environment(GalleryStore.self) private var store
    let active: Bool
    let item: GalleryItem
    let payload: AlbumDrag
    @ViewBuilder func body(content: Content) -> some View {
        if active {
            content.draggable(payload) {
                GalleryImage(item: item).environment(store)
                    .frame(width: 104, height: 104).clipShape(.rect(cornerRadius: 12))
            }
        } else { content }
    }
}

private actor VisualDistance {
    func candidates(in photos: [LocalPhoto], excluding source: String) -> [String] {
        photos.compactMap { $0.video || $0.id == source ? nil : $0.id }
    }

    func distance(id: String, target: [Double]) async -> Double? {
        guard !Task.isCancelled,
              let image = await PhoneMedia.image(id: id, large: false, cover: false, smallSize: 64),
              !Task.isCancelled, let profile = try? signature(image) else { return nil }
        return zip(target, profile).reduce(0.0) { $0 + abs($1.0 - $1.1) }
    }

    func signature(_ image: UIImage) throws -> [Double] {
        guard let cg = image.cgImage else { throw GalleryError.invalid }
        var rgba = [UInt8](repeating: 0, count: 8 * 8 * 4)
        try rgba.withUnsafeMutableBytes { buffer in
            guard
                let ctx = CGContext(
                    data: buffer.baseAddress, width: 8, height: 8, bitsPerComponent: 8, bytesPerRow: 32,
                    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            else { throw GalleryError.invalid }
            ctx.interpolationQuality = .medium
            ctx.draw(cg, in: CGRect(x: 0, y: 0, width: 8, height: 8))
        }
        return rgba.map(Double.init)
    }
}

struct SimilarBrowser: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let reference: GalleryItem
    @State private var link: AlbumLink?
    @State private var progress = "正在查找…"
    @State private var nas = false
    var body: some View {
        NavigationStack {
            VStack {
                if reference.remote != nil && reference.local != nil {
                    Picker("来源", selection: $nas) {
                        Text("本机").tag(false)
                        Text("NAS").tag(true)
                    }.pickerStyle(.segmented).padding(.horizontal)
                }
                if let link {
                    AlbumPhotos(link: link).id(link.id)
                } else {
                    Text(progress).font(.subheadline).foregroundStyle(.secondary)
                }
            }
            .navigationTitle("相似照片").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("完成") { dismiss() } }
            .task(id: nas) {
                link = nil
                progress = "正在查找…"
                do {
                    if nas || reference.local == nil {
                        guard let remote = reference.remote, let api = store.api else { throw GalleryError.unavailable(503) }
                        let result: Discovery.Results = try await api.get("ai/similar-visual/\(remote.id)", ["limit": "48"])
                        guard api.matchesAccess(store.api) else { return }
                        let photos = result.items.map(\.media).filter { $0.id != remote.id }
                        try Task.checkCancellation()
                        link = AlbumLink(
                            id: "similar-nas", title: "NAS 视觉相似", count: photos.count, symbol: "photo", preview: photos)
                    } else {
                        guard let id = reference.local?.id,
                            let image = await PhoneMedia.image(id: id, large: false, cover: false, smallSize: 64)
                        else { throw TransferError.unavailable }
                        let engine = VisualDistance()
                        let target = try await engine.signature(image)
                        let precedes: ((Double, String), (Double, String)) -> Bool = {
                            $0.0 == $1.0 ? $0.1 < $1.1 : $0.0 < $1.0
                        }
                        var matches = [(Double, String)]()
                        let generation = store.localGeneration
                        let candidates = await engine.candidates(in: store.local, excluding: id)
                        // Bound requests and memory even for a six-figure library. No network or persistent image cache.
                        for start in stride(from: 0, to: candidates.count, by: 4) {
                            try Task.checkCancellation()
                            guard store.localGeneration == generation else { throw TransferError.unavailable }
                            if start % 20 == 0 { progress = "正在比较构图和色彩 · \(start) / \(candidates.count)" }
                            await withTaskGroup(of: (Double, String)?.self) { group in
                                for photo in candidates[start..<min(start + 4, candidates.count)] {
                                    group.addTask {
                                        guard let distance = await engine.distance(id: photo, target: target),
                                              distance < 192 * 64 else { return nil }
                                        return (distance, "p:" + photo)
                                    }
                                }
                                for await match in group {
                                    if let match { matches.append(match) }
                                }
                            }
                            if matches.count > 96 { matches = Array(matches.sorted(by: precedes).prefix(48)) }
                        }
                        guard store.localGeneration == generation else { throw TransferError.unavailable }
                        try Task.checkCancellation()
                        let ids = Set(matches.sorted(by: precedes).prefix(48).map(\.1))
                        link = AlbumLink(
                            id: "similar-phone", title: "构图与色彩相近", count: ids.count, symbol: "photo", members: ids)
                    }
                } catch { if !Task.isCancelled { progress = error.localizedDescription } }
            }
        }
    }
}
