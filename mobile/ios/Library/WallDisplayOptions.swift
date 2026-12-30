import SwiftUI

struct WallDisplayOptions: View {
    @Environment(GalleryStore.self) private var store
    @Binding var useMasonry: Bool
    @Binding var groupDays: Bool
    @Binding var marker: MarkerStyle
    @Binding var fold: Bool
    @Binding var showEvents: Bool
    @Binding var showTrips: Bool
    let home: Bool
    let columns: Int
    let masonry: Bool
    let resize: (Int) -> Void
    let openCalendar: () -> Void
    let resetLanding: () -> Void

    var body: some View {
        Menu("布局与缩略图", systemImage: "square.grid.3x3") {
            Button("放大缩略图", systemImage: "plus.magnifyingglass") { resize(-1) }.disabled(columns <= 2)
            Button("缩小缩略图", systemImage: "minus.magnifyingglass") { resize(1) }.disabled(columns >= 7)
            Toggle("原比例瀑布流", isOn:$useMasonry)
            if home { Toggle("按拍摄日期分组", isOn: $groupDays).disabled(masonry) }
            Picker("缩略图状态", selection: $marker) {
                ForEach(MarkerStyle.allCases, id: \.self) { Text($0.displayTitle) }
            }
        }
        if home {
            Menu("时间与分组", systemImage: "calendar") { homeOptions }
        }
    }

    @ViewBuilder private var homeOptions: some View {
        Button("跳转到日期",systemImage:"calendar") { openCalendar() }
        Picker("排序",selection:Binding(get:{store.wallOrder},set:{ next in
            guard next != store.wallOrder else { return }
            resetLanding()
            store.wallOrder = next
            if store.api != nil && !store.offline { Task { await store.refreshRemote() } }
        })) {
            ForEach(WallOrder.allCases,id:\.self) { Text($0.label).tag($0) }
        }.disabled(store.catalog?.legacy != nil && store.source != .phone)
        Toggle("折叠连拍和相似照片",isOn:$fold)
        Toggle("按时间和地点分事件",isOn:$showEvents)
        Toggle("显示旅行片段",isOn:$showTrips)
    }
}
