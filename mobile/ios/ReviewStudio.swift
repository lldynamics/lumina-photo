import SwiftUI

@MainActor @Observable final class ReviewBook {
    private static let file = URL.applicationSupportDirectory.appending(path: "LocalReviewChoices.json")
    var choices = ReviewDecisions()
    var revision = 0
    var issue: String?

    init() {
        if let data = try? Data(contentsOf: Self.file) {
            do { choices = try JSONDecoder().decode(ReviewDecisions.self, from: data) }
            catch { issue = "无法读取上次的复核列表。" }
        }
    }
    func edit(_ update: (inout ReviewDecisions) -> Void) {
        update(&choices)
        revision += 1
        do {
            try FileManager.default.createDirectory(at: URL.applicationSupportDirectory, withIntermediateDirectories: true)
            try JSONEncoder().encode(choices).write(to: Self.file, options: [.atomic, .completeFileProtection])
            issue = nil
        } catch { issue = "复核选择未写入设备，请检查存储空间。" }
    }
    func prune(_ photos: [LocalPhoto]) {
        guard !choices.pending.isEmpty else { return }
        edit { $0.prune(photos) }
    }
    func clear() {
        choices = ReviewDecisions()
        if FileManager.default.fileExists(atPath: Self.file.path) {
            do { try FileManager.default.removeItem(at: Self.file) }
            catch { issue = "无法清除复核记录。" }
        }
    }
}

struct ReviewRow: View {
    @Environment(GalleryStore.self) private var store
    let group: ReviewSet
    var body: some View {
        let keeper = store.review.choices.keeper(group)
        let estimate = group.estimate(keeping: keeper?.id ?? "", records: store.insights.records)
        HStack {
            if let keeper {
                GalleryImage(item: GalleryItem(local: keeper))
                    .frame(width: 62, height: 62).clipShape(.rect(cornerRadius: 10))
                    .overlay(alignment: .topLeading) {
                        Image(systemName: "checkmark.seal.fill").foregroundStyle(.white, .teal)
                    }
            }
            VStack(alignment: .leading, spacing: 4) {
                Text("\(group.kind) · \(group.photos.count) 项").font(.headline)
                Text("其余原件约 " + formatByteSize(estimate.bytes) + (estimate.unknown == 0 ? "" : " · \(estimate.unknown) 项未知"))
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }.accessibilityElement(children: .combine)
    }
}

struct ReviewStudio: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let group: ReviewSet
    @State private var comparing: [GalleryItem] = []
    @State private var compare = false
    @State private var viewer: ViewerSelection?
    private var book: ReviewBook { store.review }
    var body: some View {
        List {
            if let keeper = book.choices.keeper(group) {
                let recommended = group.photos.first?.id == keeper.id
                let estimate = group.estimate(keeping: keeper.id, records: store.insights.records)
                Section {
                    Button { open(keeper) } label: {
                        CoverArt(item: GalleryItem(local: keeper),
                            title: recommended ? (group.kind == "连拍" ? "连拍优选" : "推荐保留") : "你选择保留",
                            subtitle: keeper.date.formatted(), symbol: "checkmark.seal", ratio: 1.85)
                    }.buttonStyle(.plain)
                    if recommended {
                        Text(group.reasons(for: keeper, records: store.insights.records).joined(separator: " · "))
                    } else if let first = group.photos.first {
                        Button("恢复推荐项") { book.edit { $0.choose(first, in: group) } }
                    }
                    Text("保留这一项，其余原件合计约 " + formatByteSize(estimate.bytes) +
                         (estimate.unknown == 0 ? "" : "，另有 \(estimate.unknown) 项大小未知"))
                        .font(.footnote).foregroundStyle(.secondary)
                    if group.kind == "相似" {
                        Button("不是相似照片", systemImage: "eye.slash") {
                            book.edit { $0.dismiss(group) }
                            dismiss()
                        }
                    }
                } footer: { Text("仅标记建议，不会自动删除。实际释放的空间取决于本机原件和系统存储策略。") }
                Section("逐项比较") {
                    ForEach(group.photos) { photo in
                        let retained = keeper.id == photo.id
                        let pending = book.choices.pending[photo.id] != nil
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Button { open(photo) } label: {
                                    GalleryImage(item: GalleryItem(local: photo)).frame(width: 84, height: 84)
                                        .clipShape(.rect(cornerRadius: 11))
                                }.accessibilityLabel("查看照片")
                                VStack(alignment: .leading) {
                                    if retained { Label("保留", systemImage: "checkmark.seal.fill").foregroundStyle(.teal) }
                                    Text(photo.date.formatted()).font(.subheadline)
                                    if let record = store.insights.records[photo.id] {
                                        Text((record.bytes > 0 ? formatByteSize(record.bytes) : "大小未知") + " · " +
                                             (record.problems.isEmpty ? "未标记画质问题" : record.problems.joined(separator: "、")))
                                            .font(.caption).foregroundStyle(.secondary)
                                    }
                                }
                            }
                            if !retained {
                                ViewThatFits(in: .horizontal) {
                                    HStack { controls(photo, keeper, pending) }
                                    VStack(alignment: .leading) { controls(photo, keeper, pending) }
                                }
                            }
                        }.buttonStyle(.borderless)
                    }
                }
            }
            NavigationLink("待复核列表 · \(book.choices.pending.count) 项") { PendingReview() }
            if let issue = book.issue { Text(issue).foregroundStyle(.red) }
        }.navigationTitle(group.kind)
            .fullScreenCover(isPresented: $compare) { PhotoCompare(photos: comparing) }
            .fullScreenCover(item: $viewer) { GalleryViewer(selection: $0, moved: { _ in }) }
            .onChange(of: store.localGeneration) { _, _ in
                let members = Dictionary(group.photos.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
                var seen = 0
                for photo in store.local {
                    guard let previous = members[photo.id] else { continue }
                    guard previous.modified == photo.modified else { dismiss(); return }
                    seen += 1
                    if seen == members.count { return }
                }
                if seen != members.count { dismiss() }
            }
            .onChange(of: store.status) { _, _ in dismiss() }
    }

    @ViewBuilder private func controls(_ photo: LocalPhoto, _ keeper: LocalPhoto, _ pending: Bool) -> some View {
        Button("改为保留") { book.edit { $0.choose(photo, in: group) } }
        if !keeper.video && !photo.video {
            Button("联动对比") {
                comparing = [keeper, photo].map { GalleryItem(local: $0) }
                compare = true
            }
        }
        Button(pending ? "移出待复核" : "加入待复核") { book.edit { $0.queue(photo, in: group) } }
            .disabled(photo.modified == nil)
    }
    private func open(_ photo: LocalPhoto) {
        guard let index = group.photos.firstIndex(where: { $0.id == photo.id }) else { return }
        let items = group.photos.map { GalleryItem(local: $0) }
        viewer = ViewerSelection(id: items[index].id, items: items, index: index)
    }
}

struct PendingReview: View {
    @EnvironmentObject private var work: UploadModel
    @Environment(GalleryStore.self) private var store
    @State private var receipts = false
    @State private var viewer: ViewerSelection?
    var body: some View {
        let pending = store.review.choices.pending
        let photos = store.local.filter { pending[$0.id] != nil && pending[$0.id] == $0.modified }
        List {
            Section {
                Button("前往备份回执复核 · \(photos.count) 项", systemImage: "checkmark.shield") {
                    receipts = true
                }.disabled(photos.isEmpty)
            } footer: {
                Text("只显示仍可访问、未被修改的本机照片。进入回执页不会自动勾选或删除照片。")
            }
            ForEach(photos) { photo in
                Button {
                    let items = photos.map { GalleryItem(local: $0) }
                    viewer = ViewerSelection(id: "p:" + photo.id, items: items, index: photos.firstIndex { $0.id == photo.id } ?? 0)
                } label: {
                    HStack {
                        GalleryImage(item: GalleryItem(local: photo)).frame(width: 60, height: 60).clipped()
                        Text(photo.date.formatted())
                        Spacer()
                        Text(store.signal(GalleryItem(local: photo), work: work).rawValue).font(.caption)
                    }
                }.swipeActions {
                    Button("移出列表") { store.review.edit { $0.pending[photo.id] = nil } }.tint(.orange)
                }
            }
        }.navigationTitle("待复核")
            .sheet(isPresented: $receipts) { TransferView(reviewIDs: Set(photos.map(\.id))) }
            .fullScreenCover(item: $viewer) { GalleryViewer(selection: $0, moved: { _ in }) }
    }
}
