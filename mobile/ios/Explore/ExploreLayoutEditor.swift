import SwiftUI

struct ExploreLayoutEditor: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @AppStorage("explore.sections") private var order = ""
    @AppStorage("explore.hidden") private var hidden = ""
    @AppStorage("explore.pins") private var pins = ""
    @AppStorage("explore.remember") private var remember = true
    @State private var clear = false
    @State private var issue: String?
    private var layout: ExploreLayout { .init(order: order, hiding: hidden, pins: pins) }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(layout.ordered) { item in
                        let visible = !layout.hidden.contains(item)
                        let pinned = layout.pinned.contains(item)
                        HStack {
                            Text(item.rawValue).foregroundStyle(visible ? .primary : .secondary)
                            Spacer()
                            Button {
                                var selected = layout.pinned
                                if pinned { selected.remove(item) } else { selected.insert(item) }
                                pins = ExploreLayout.encode(layout.ordered.filter(selected.contains))
                            } label: {
                                Image(systemName: pinned ? "pin.fill" : "pin").frame(width: 44, height: 44)
                            }.disabled(!visible)
                                .accessibilityLabel((pinned ? "取消置顶" : "置顶") + item.rawValue)
                            Button {
                                var disabled = layout.hidden
                                if visible { disabled.insert(item) } else { disabled.remove(item) }
                                hidden = ExploreLayout.encode(layout.ordered.filter(disabled.contains))
                                pins = ExploreLayout.encode(layout.ordered.filter(layout.pinned.subtracting(disabled).contains))
                            } label: {
                                Image(systemName: visible ? "eye" : "eye.slash").frame(width: 44, height: 44)
                            }.disabled(visible && layout.visible.count == 1)
                                .accessibilityLabel((visible ? "隐藏" : "显示") + item.rawValue)
                        }.buttonStyle(.borderless)
                            .listRowInsets(EdgeInsets(top: 4, leading: 18, bottom: 4, trailing: 14))
                    }.onMove { from, to in
                        var updated = layout.ordered
                        updated.move(fromOffsets: from, toOffset: to)
                        order = ExploreLayout.encode(updated)
                    }
                } header: { Text("排列、置顶和隐藏") } footer: {
                    Text("拖动调整顺序。置顶模块优先显示，没有内容的模块会自动收起。")
                }
                Section {
                    Toggle("记录最近浏览和编辑", isOn: $remember)
                    Button("清空当前最近记录", role: .destructive) { clear = true }
                    if let issue { Text(issue).foregroundStyle(.red).font(.callout) }
                } footer: {
                    Text("最近记录和草稿仅在本机保存，按登录账号分开。到期锁定，退出时移除该账号的记录与草稿。")
                }
                Button("恢复默认布局") { order = ""; hidden = ""; pins = "" }
            }
            .environment(\.editMode, .constant(.active))
            .navigationTitle("自定义探索").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
            .confirmationDialog("清空当前浏览和编辑记录？照片、编辑效果和回忆草稿都会保留。",
                                isPresented: $clear, titleVisibility: .visible) {
                Button("清空记录", role: .destructive) {
                    let scope = store.visibleScope
                    Task {
                        do {
                            try await StudioArchive.shared.clearHistory(scope)
                            store.studioGeneration += 1
                            issue = nil
                        } catch { issue = error.localizedDescription }
                    }
                }
            }
        }
    }
}
