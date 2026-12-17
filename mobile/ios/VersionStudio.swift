import SwiftUI

struct VersionStudio: View {
    @Environment(\.dismiss) private var dismiss
    let key: String
    let image: UIImage
    let draft: Adjustments
    let batch: Bool
    var restore: (Adjustments, Bool) -> Void

    @State private var tab = 0
    @State private var versions = [EditVersion]()
    @State private var presets = [EditVersion]()
    @State private var name = ""
    @State private var naming = false
    @State private var comparison: VersionPair?
    @State private var removal: EditVersion?
    @State private var issue: String?
    @State private var current: EditVersion?
    @State private var original = EditVersion(edit: Adjustments(), origin: .original)

    private var choices: [EditVersion] { [current, original].compactMap { $0 } + versions }
    private var isPreset: Bool { tab == 1 }
    private var saveTitle: String { isPreset ? "保存调色预设" : "保存命名版本" }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Picker("浏览", selection: $tab) {
                        Text("编辑历史").tag(0)
                        Text("个人预设").tag(1)
                    }.pickerStyle(.segmented)
                    Button(saveTitle, systemImage: "plus.circle") { name = ""; naming = true }
                        .accessibilityIdentifier("versions.save")
                    if !isPreset, let current {
                        Button("对比任意两个版本", systemImage: "rectangle.split.2x1") {
                            comparison = VersionPair(a: versions.first(where: { $0.edit != draft }) ?? original, b: current)
                        }.accessibilityIdentifier("versions.compare")
                    }
                } footer: {
                    Text(isPreset ? "预设保存在这台设备，只替换色彩和光效。构图保持不变。" :
                         (batch ? "显示当前示例照片的版本。载入后仍需确认批量套用。" :
                            "每次完成编辑都会自动记录。载入只改变预览，点「完成」才会应用。命名版本会立即保存在本机。"))
                }
                if isPreset {
                    Section("我的调色") {
                        if presets.isEmpty {
                            ContentUnavailableView("还没有个人预设", systemImage: "slider.horizontal.3",
                                                   description: Text("把当前照片的光效和色彩保存下来，下次可以直接套用。"))
                        }
                        ForEach(presets) { preset in
                            row(preset)
                                .swipeActions(allowsFullSwipe: false) {
                                    Button("删除", role: .destructive) { removal = preset }
                                }
                        }
                    }
                } else {
                    Section("当前照片") { row(original) }
                    let named = versions.filter { $0.name != nil }
                    if !named.isEmpty { Section("命名版本") { ForEach(named) { row($0) } } }
                    Section("自动记录") {
                        let automatic = versions.filter { $0.name == nil }
                        if automatic.isEmpty { Text("完成第一次调整后在这里查看历史。").foregroundStyle(.secondary) }
                        ForEach(automatic) { row($0) }
                    }
                }
            }
            .navigationTitle("版本与预设").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } } }
            .onAppear {
                if current == nil { current = EditVersion(edit: draft, origin: .current); tab = batch ? 1 : 0 }
                reload()
            }
            .alert(saveTitle, isPresented: $naming) {
                TextField("名称", text: $name).accessibilityIdentifier("versions.name")
                Button("取消", role: .cancel) {}
                Button("保存") {
                    do { try EditHistory.save(draft, named: name, photoKey: isPreset ? nil : key); reload() }
                    catch { issue = error.localizedDescription }
                }
            }
            .alert("删除调色预设？", isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } }),
                   presenting: removal) { entry in
                Button("删除", role: .destructive) {
                    do { try EditHistory.removePreset(entry.id); reload() } catch { issue = error.localizedDescription }
                }
                Button("取消", role: .cancel) {}
            } message: { Text("已应用「\($0.title)」的照片会保持原样。") }
            .alert("无法更新版本", isPresented: Binding(get: { issue != nil }, set: { if !$0 { issue = nil } })) {
                Button("好") {}
            } message: { Text(issue ?? "") }
            .navigationDestination(isPresented: Binding(get: { comparison != nil }, set: { if !$0 { comparison = nil } })) {
                if let comparison {
                    VersionCompare(image: image, choices: choices, pair: comparison) { edit in
                        restore(edit, false)
                        dismiss()
                    }
                }
            }
        }.preferredColorScheme(.dark)
    }

    private func reload() {
        do {
            versions = try EditHistory.versions(key)
            presets = try EditHistory.presets()
        } catch { issue = error.localizedDescription }
    }

    private func row(_ entry: EditVersion) -> some View {
        Button {
            restore(isPreset ? draft.colors(from: entry.edit) : entry.edit, isPreset)
            dismiss()
        } label: {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(entry.title).font(.headline).foregroundStyle(.primary)
                    if entry.origin != .original {
                        Text(entry.date.formatted(date: .abbreviated, time: .standard)).font(.caption).foregroundStyle(.secondary)
                    }
                    Text(entry.detail).font(.subheadline).foregroundStyle(.secondary)
                }
                Spacer()
                Text(isPreset ? "套用" : "载入").font(.subheadline.weight(.medium)).foregroundStyle(.tint)
            }.contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityIdentifier("versions.row." + entry.title)
    }
}

private struct VersionPair: Equatable {
    var a: EditVersion
    var b: EditVersion
}

private struct VersionCompare: View {
    let image: UIImage
    let choices: [EditVersion]
    @State var pair: VersionPair
    let restore: (Adjustments) -> Void
    @State private var result: (UIImage, UIImage)?
    @State private var issue: String?

    var body: some View {
        VStack {
            selector("左侧", $pair.a, excluding: pair.b.id)
            selector("右侧", $pair.b, excluding: pair.a.id)
            Group {
                if let issue { ContentUnavailableView("无法渲染", systemImage: "photo", description: Text(issue)) }
                else if let result {
                    EditWipe(before: result.0, after: result.1, leftTitle: pair.a.title, rightTitle: pair.b.title)
                } else { ProgressView("生成预览…") }
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
            HStack {
                Button("载入左侧") { restore(pair.a.edit) }
                Button("左右互换", systemImage: "arrow.left.arrow.right") {
                    let previous = pair.a
                    pair.a = pair.b
                    pair.b = previous
                }.labelStyle(.iconOnly)
                Button("载入右侧") { restore(pair.b.edit) }
            }.buttonStyle(.bordered).disabled(result == nil)
        }.padding()
        .navigationTitle("版本对比").navigationBarTitleDisplayMode(.inline)
        .task(id: pair) {
            issue = nil
            result = nil
            let selected = pair
            do {
                let a = try await PictureRenderer.shared.render(image, edit: selected.a.edit, small: true)
                let b = try await PictureRenderer.shared.render(image, edit: selected.b.edit, small: true)
                if !Task.isCancelled { result = (a, b) }
            } catch { if !Task.isCancelled { issue = error.localizedDescription } }
        }
    }

    private func selector(_ title: String, _ entry: Binding<EditVersion>, excluding other: UUID) -> some View {
        HStack {
            Text(title).font(.subheadline)
            Spacer()
            Menu {
                ForEach(choices.filter { $0.id != other }) { version in
                    Button(label(version)) { entry.wrappedValue = version }
                }
            } label: {
                Label(label(entry.wrappedValue), systemImage: "chevron.up.chevron.down")
                    .font(.subheadline).lineLimit(2)
            }.accessibilityLabel(title + "版本")
        }
    }

    private func label(_ version: EditVersion) -> String {
        if version.origin == .original || version.origin == .current { return version.title }
        let index = choices.firstIndex { $0.id == version.id } ?? 0
        return "\(choices.count - index) · \(version.title) · \(version.date.formatted(date: .numeric, time: .shortened))"
    }
}
