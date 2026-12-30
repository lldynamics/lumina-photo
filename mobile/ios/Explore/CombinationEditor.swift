import Photos
import SwiftUI

extension AlbumMembership {
    // Only manually created albums count. System collections (Videos, Recents,
    // Favorites) would incorrectly make every visible photo look filed.
    static func resolve(_ links: [AlbumLink], needed: Bool) async throws -> Self? {
        guard needed else { return nil }
        let job = Task.detached(priority: .userInitiated) { () throws -> Self in
            var result = Self()
            for link in links where link.editable && link.localID != nil {
                try Task.checkCancellation()
                guard let id = link.localID else { continue }
                if let members = link.members {
                    for member in members where member.hasPrefix("p:") {
                        let local = String(member.dropFirst(2))
                        if isWeChat(link.title) { result.wechat.insert(local) }
                        else { result.filed.insert(local) }
                        if familyName(link.title) { result.family.insert(local) }
                    }
                    continue
                }
                guard let album = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [id], options: nil).firstObject
                else { throw GalleryError.mismatch }
                let family = familyName(album.localizedTitle ?? link.title)
                let chat = isWeChat(album.localizedTitle ?? link.title)
                let options = PHFetchOptions()
                options.includeAllBurstAssets = true
                let assets = PHAsset.fetchAssets(in: album, options: options)
                for offset in 0..<assets.count {
                    if offset.isMultiple(of: 256) { try Task.checkCancellation() }
                    let identifier = assets.object(at: offset).localIdentifier
                    if chat { result.wechat.insert(identifier) } else { result.filed.insert(identifier) }
                    if family { result.family.insert(identifier) }
                }
            }
            return result
        }
        return try await withTaskCancellationHandler { try await job.value } onCancel: { job.cancel() }
    }
}

struct ConditionEditor: View {
    struct Token: Identifiable {
        let id = UUID()
        let index: Int
        let value: String
        let facet: SearchPreset.Facet?
    }

    @Environment(\.dismiss) private var dismiss
    @Environment(GalleryStore.self) private var store
    let token: Token
    let apply: (String?, SearchPreset.Facet?) -> Void
    @State private var word = ""

    private var links: [AlbumLink] {
        let list = token.facet?.name == "personId" ? store.discovery.people : store.discovery.cities
        return list.filter { word.isEmpty || $0.title.localizedStandardContains(word) }
    }

    var body: some View {
        NavigationStack {
            Group {
                if let facet = token.facet {
                    Form {
                        Section("当前条件") {
                            Text(token.value).font(.headline)
                            removeCondition
                        }
                        Section("选择替换项") {
                            TextField("查找名称", text: $word)
                            ForEach(links) { link in
                                Button(link.title) {
                                    if let id = link.filter[facet.name] {
                                        apply(nil, .init(label: link.title, name: facet.name, value: id))
                                        dismiss()
                                    }
                                }
                            }
                        }
                    }
                } else {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 16) {
                            TextField("筛选条件或关键词", text: $word)
                                .textFieldStyle(.roundedBorder).accessibilityIdentifier("condition.field")
                            Text("可填日期、城市或识别词，也可以用空格组合多个条件。")
                                .font(.footnote).foregroundStyle(.secondary)
                            quick("时间", ["昨天","上个月","去年","今年","最近7天","最近3个月","最近半年"])
                            quick("内容", ["照片","视频","实况","截图","收藏","家人","合照"])
                            quick("NAS", ["1星以上","2星以上","3星以上","4星以上","5星","RAW","待整理"])
                            quick("进阶", ["2020年以前","未收藏","晚上","有人物","1GB以上","截图或微信图片"])
                            quick("整理与备份", ["未加入相册","已加入相册","未独立备份","已独立备份"])
                            Divider()
                            removeCondition
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding()
                    }
                    .scrollDismissesKeyboard(.interactively)
                }
            }
            .navigationTitle("修改筛选条件").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                if token.facet == nil {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("应用") { apply(word.trimmingCharacters(in: .whitespacesAndNewlines), nil); dismiss() }
                            .disabled(word.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            .accessibilityIdentifier("condition.apply")
                    }
                }
            }
            .onAppear { if token.facet == nil { word = token.value } }
        }
    }

    private var removeCondition: some View {
        Button("移除这个条件", systemImage: "minus.circle") { apply(nil, nil); dismiss() }
    }

    private func quick(_ title: String, _ words: [String]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.headline).accessibilityAddTraits(.isHeader)
            ConditionRows {
                ForEach(words, id: \.self) { value in
                    Button { word = value } label: {
                        HStack(spacing: 5) {
                            if word == value { Image(systemName: "checkmark") }
                            Text(value).multilineTextAlignment(.leading)
                        }
                        .font(.subheadline)
                        .padding(.horizontal, 12).padding(.vertical, 8)
                        .background(word == value ? Color.accentColor.opacity(0.14) : Color.secondary.opacity(0.1),
                                    in: RoundedRectangle(cornerRadius: 16))
                        .frame(minHeight: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(word == value ? .isSelected : [])
                    .accessibilityIdentifier("condition.quick." + value)
                }
            }
        }
    }
}

struct ConditionBar: View {
    @Environment(GalleryStore.self) private var store
    @Bindable var model: PhotoSearch
    let resign: () -> Void
    @State private var editing: ConditionEditor.Token?

    private var draft: SearchPreset { model.draft }
    var body: some View {
        HStack(alignment: .top, spacing: 6) {
            if draft.tokens.count + draft.facets.count > 8 {
                ScrollView(.horizontal) { HStack(spacing: 6) { conditions } }
                    .scrollIndicators(.hidden)
            } else {
                ConditionRows { conditions }
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            let pinned = model.history.saved.contains(draft)
            Button(pinned ? "取消保存搜索" : "保存搜索", systemImage: pinned ? "bookmark.fill" : "bookmark") {
                model.history.pin(draft)
                model.persist()
            }.labelStyle(.iconOnly).frame(minWidth: 44, minHeight: 44)
        }
        .sheet(item: $editing) { entry in
            ConditionEditor(token: entry) { word, facet in change(entry, to: word, facet: facet) }
                .presentationDetents([.medium, .large])
        }
    }

    @ViewBuilder private var conditions: some View {
        ForEach(Array(draft.facets.enumerated()), id: \.offset) { i, item in
            chip(.init(index: i, value: item.label, facet: item))
        }
        ForEach(Array(draft.tokens.enumerated()), id: \.offset) { i, word in
            chip(.init(index: i, value: word, facet: nil))
        }
    }

    private func chip(_ entry: ConditionEditor.Token) -> some View {
        HStack(spacing: 0) {
            Button {
                resign()
                editing = entry
            } label: {
                Label(entry.value, systemImage: "chevron.down").labelStyle(ConditionLabel())
                    .padding(.leading, 12).frame(minHeight: 44)
            }.accessibilityLabel("修改" + entry.value).accessibilityIdentifier("filter.edit." + entry.value)
            Button { change(entry, to: nil, facet: nil) } label: {
                Image(systemName: "xmark.circle.fill").frame(width: 44, height: 44).contentShape(Rectangle())
            }.accessibilityLabel("移除" + entry.value).accessibilityIdentifier("filter.remove." + entry.value)
        }.buttonStyle(.plain).font(.subheadline.weight(.medium)).foregroundStyle(.tint)
            .background(.tint.opacity(0.12), in: Capsule())
    }

    private struct ConditionLabel: LabelStyle {
        func makeBody(configuration: Configuration) -> some View {
            HStack(spacing: 4) { configuration.title.lineLimit(2); configuration.icon.font(.caption2) }
        }
    }

    private func change(_ entry: ConditionEditor.Token, to word: String?, facet: SearchPreset.Facet?) {
        var value = draft
        if let prior = entry.facet {
            guard value.facets.indices.contains(entry.index), value.facets[entry.index] == prior else { return }
            if let facet { value.facets[entry.index] = facet }
            else { value.facets.remove(at: entry.index) }
        } else {
            guard value.tokens.indices.contains(entry.index), value.tokens[entry.index] == entry.value else { return }
            value.replaceToken(at: entry.index, with: word)
        }
        model.draft = value
        model.run(store, typing: true)
    }
}

// Wrap common queries at whole condition boundaries. Each tag keeps its own
// edit and removal targets even on narrow phones and with larger type.
private struct ConditionRows: Layout {
    private let gap: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        positions(subviews, width: proposal.width ?? .infinity).size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let rects = positions(subviews, width: bounds.width).frames
        for (view, rect) in zip(subviews, rects) {
            view.place(at: CGPoint(x: bounds.minX + rect.minX, y: bounds.minY + rect.minY),
                       anchor: .topLeading, proposal: ProposedViewSize(rect.size))
        }
    }

    private func positions(_ subviews: Subviews, width: CGFloat) -> (size: CGSize, frames: [CGRect]) {
        var frames = [CGRect]()
        var x: CGFloat = 0, y: CGFloat = 0, right: CGFloat = 0, bottom: CGFloat = 0
        for view in subviews {
            let ideal = view.sizeThatFits(.unspecified)
            let size = ideal.width > width ? view.sizeThatFits(.init(width: max(0, width), height: nil)) : ideal
            if x > 0 && x + size.width > width { x = 0; y = bottom + gap }
            frames.append(CGRect(origin: CGPoint(x: x, y: y), size: size))
            right = max(right, x + size.width)
            bottom = max(bottom, y + size.height)
            x += size.width + gap
        }
        return (CGSize(width: right, height: bottom), frames)
    }
}
