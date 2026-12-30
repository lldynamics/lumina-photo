import SwiftUI

enum WallBookmark {
    static func key(scope: UUID?, source: PhotoSource, filter: BackupFilter, favorites: Bool = false) -> String {
        "wall." + (scope?.uuidString ?? "device") + "." + WallFilter(source: source, favorites: favorites, status: filter).bookmark
    }
    static func save(_ item: GalleryItem, key: String) {
        UserDefaults.standard.set(item.id, forKey: key)
        UserDefaults.standard.set(item.remote?.id, forKey: key + ".remote")
    }
    static func remote(scope: UUID) -> Int? {
        let defaults = UserDefaults.standard
        let filter = BackupFilter(rawValue: defaults.string(forKey: "gallery.backup.filter") ?? "") ?? .all
        let selection = WallFilter(savedSource: defaults.string(forKey: "gallery.last.source") ?? "",
                                   favorites: defaults.bool(forKey: "gallery.favoriteOnly"), status: filter)
        guard selection.pagesNAS else { return nil }
        let order = WallOrder(rawValue: defaults.string(forKey: "wall.order") ?? "") ?? .capture
        let suffix = order == .capture ? "" : "." + order.rawValue
        return defaults.object(forKey: key(scope: scope, source: selection.source, filter: filter) + suffix + ".remote") as? Int
    }
}

struct WallDayHeader: View {
    let day: TimelineDay
    let source: PhotoSource
    let month: String
    let partial: Bool
    let compact: Bool
    let trip: Int?
    let showEvents: Bool
    let calendar: () -> Void
    let select: () -> Void
    let range: () -> Void
    let showTrip: () -> Void
    let event: (Range<Int>) -> Void
    @AppStorage("map.resolve") private var resolve = false

    private var title: String {
        let cal = WallDate.calendar
        if cal.isDateInToday(day.date) { return "今天 " + day.date.formatted(.dateTime.weekday(.wide)) }
        if cal.isDateInYesterday(day.date) { return "昨天 " + day.date.formatted(.dateTime.weekday(.wide)) }
        if let prior = cal.date(byAdding:.day,value:-2,to:Date()), cal.isDate(prior,inSameDayAs:day.date) { return "前天" }
        if day.date == .distantPast { return WallDate.title(day.stamp) }
        // The month row above already names the year and month. Repeat only what it lacks.
        if showsMonth { return day.date.formatted(.dateTime.month().day().weekday(.abbreviated)) }
        if cal.component(.year, from: day.date) == cal.component(.year, from: Date()) {
            return day.date.formatted(.dateTime.month().day().weekday(.abbreviated))
        }
        return day.date.formatted(.dateTime.year().month().day().weekday(.abbreviated))
    }
    private var showsMonth: Bool { day.startsMonth && !compact && day.date != .distantPast }
    private var count: String {
        let label = compact || day.videos == 0 ? "\(day.range.count) 项" : "\(day.range.count-day.videos) 张 · \(day.videos) 视频"
        return (partial ? "已载 " : "") + label
    }
    var body: some View {
        VStack(alignment:.leading,spacing:4) {
            if showsMonth {
                HStack {
                    Button(WallDate.title(WallDate.month(day.stamp)),action:calendar).font(.title3.bold())
                    Spacer()
                    if !month.isEmpty { Text(month).font(.caption).foregroundStyle(.secondary) }
                }
            }
            ViewThatFits(in:.horizontal) {
                HStack(spacing:7) { date; location; Spacer(minLength:0); details }.fixedSize(horizontal:true,vertical:false)
                VStack(alignment:.leading,spacing:2) { date; HStack { location; Spacer(); details } }
            }
            if let trip, !compact {
                Button(action:showTrip) { Label("旅行片段 · 展开 \(trip) 项",systemImage:"map").font(.caption.bold()) }
            }
        }.font(.subheadline).buttonStyle(.plain)
            .padding(.horizontal,GalleryStyle.inset).padding(.vertical,compact ? 4 : 6)
            .frame(maxWidth:.infinity,alignment:.leading)
            .background(.ultraThinMaterial)
            .overlay(alignment: .bottom) { Divider().opacity(0.28) }
    }
    private var date: some View {
        Button(action:calendar) {
            HStack(spacing:4) { Text(title).fontWeight(.semibold); Image(systemName:"chevron.down").font(.caption2) }
                .frame(minHeight:44).contentShape(Rectangle())
        }.accessibilityAddTraits(.isHeader).accessibilityHint("跳转到日期")
            .contextMenu { Button("从此日期开始选择", action: range) }
    }
    @ViewBuilder private var details: some View {
        if showEvents && !day.events.isEmpty {
            Menu {
                let bounds = [0] + day.events + [day.range.count]
                ForEach(0..<(bounds.count-1),id:\.self) { i in
                    Button("片段 \(i+1) · \(bounds[i+1]-bounds[i]) 项") {
                        event((day.range.lowerBound+bounds[i])..<(day.range.lowerBound+bounds[i+1]))
                    }
                }
            } label: {
                Label("\(day.events.count+1) 个片段",systemImage:"rectangle.stack").font(.caption).foregroundStyle(.secondary)
            }.accessibilityHint("按时间和地点查看当天的片段")
        }
        Button(action: select) {
            Text(count)
                .font(.caption.weight(.medium))
                .monospacedDigit()
                .foregroundStyle(.secondary)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(.secondary.opacity(0.1), in: Capsule())
                .frame(minHeight: 32)
                .contentShape(Rectangle())
        }.accessibilityHint("选择当天已加载项目")
    }
    @ViewBuilder private var location: some View {
        if let target = day.mapTarget(source: source), day.place != nil || resolve {
            NavigationLink {
                DayPhotoMap(target: target)
            } label: {
                HStack(spacing: 3) {
                    Image(systemName: "mappin").imageScale(.small)
                    if let name = day.place { Text(name) }
                    else if let lat = day.latitude, let lng = day.longitude { PlaceLabel(lat:lat,lng:lng,title:nil) }
                }
            }.font(.caption).foregroundStyle(.secondary).lineLimit(1).accessibilityHint("打开地图相册")
        }
    }
}

// NAS queries use the server selection and page through the entire matching range.
struct NASFilterView: View {
    @Environment(\.dismiss) private var dismiss
    @State var favorites = false
    @State var inbox = false
    @State private var stars = 0
    @State private var kind = "全部"
    private var results: AlbumLink {
        var query = kind == "全部" ? [:] : PhotoQuery(kind).filter
        if stars > 0 { query["minRating"] = String(stars) }
        if inbox { query["inbox"] = "1" }
        if favorites { query["favorite"] = "1" }
        let title = [inbox ? "NAS 待整理" : "NAS", kind, stars > 0 ? "\(stars) 星以上" : "", favorites ? "收藏" : ""]
            .filter { !$0.isEmpty }.joined(separator: " · ")
        return AlbumLink(id: "nas-filter-" + title, title: title, count: 0, symbol: "tray", filter: query)
    }

    var body: some View {
        NavigationStack {
            let link = results
            AlbumPhotos(link: link).id(link.id)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("完成") { dismiss() } }
                    ToolbarItem(placement: .topBarTrailing) {
                        Menu {
                            Picker("最低星级", selection: $stars) {
                                Text("不限星级").tag(0)
                                ForEach(1...5, id: \.self) { Text("\($0) 星及以上").tag($0) }
                            }
                            Picker("媒体类型", selection: $kind) {
                                ForEach(["全部", "照片", "视频", "实况", "RAW", "截图"], id: \.self) { Text($0) }
                            }
                            Toggle("仅待整理", isOn: $inbox)
                            Toggle("仅收藏", isOn: $favorites)
                        } label: { Label("星级与媒体类型", systemImage: "line.3.horizontal.decrease.circle") }
                    }
                }
        }
    }
}
