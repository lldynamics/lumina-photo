import SwiftUI

struct OrganizationCenter: View {
    @Environment(GalleryStore.self) private var store
    @State private var report = OrganizationReport()
    @State private var busy = false
    @State private var issue: String?
    @State private var today = Calendar.current.startOfDay(for: .now)
    @State private var reload = 0
    private var book: ReviewBook { store.review }
    private var key: String {
        "\(store.visibleScope?.uuidString ?? "")-\(store.localGeneration)-\(store.insights.revision)-\(book.revision)-\(store.canRead)-\(store.studioGeneration)-\(today)-\(reload)"
    }

    var body: some View {
        List {
            if let issue = book.issue ?? issue { Text(issue).foregroundStyle(.orange) }
            if store.canRead {
                Section {
                    NavigationLink { InsightPanel() } label: {
                        Label("分析照片与画质", systemImage: "viewfinder")
                    }
                    if busy { ProgressView("正在核对图库、相册和备份记录…") }
                    else if report.unanalyzed > 0 || report.unknownVideos > 0 {
                        Text("尚有 \(report.unanalyzed) 张照片未分析，\(report.unknownVideos) 个视频大小未知。")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                } footer: {
                    Text("各项建议可能重叠。复核标记可以撤销，移除照片仍需单独核对并确认。")
                }
                Section("逐组比较") {
                    ForEach(["完全重复", "相似", "连拍"], id: \.self) { kind in
                        let groups = report.groups[kind] ?? []
                        NavigationLink {
                            OrganizationGroups(kind: kind, groups: groups)
                        } label: {
                            LabeledContent {
                                Text("\(groups.count) 组").monospacedDigit()
                            } label: {
                                Label(kind == "完全重复" ? "重复照片" : kind + "照片",
                                      systemImage: kind == "完全重复" ? "square.on.square" : "rectangle.stack")
                            }
                        }.disabled(busy || groups.isEmpty)
                    }
                }
                Section("按项目复核") {
                    ForEach(OrganizationCategory.allCases) { category in
                        let photos = report.entries[category] ?? []
                        NavigationLink {
                            OrganizationItems(category: category, photos: photos)
                        } label: {
                            LabeledContent {
                                Text("\(photos.count) 项").monospacedDigit()
                            } label: {
                                Label(category.rawValue, systemImage: category.icon)
                            }
                        }.disabled(busy || photos.isEmpty)
                    }
                }
                Section("整理记录") {
                    NavigationLink("待复核列表 · \(book.choices.pending.count) 项") { PendingReview() }
                    UndoReview()
                    let ignored = book.choices.hidden.count + (book.choices.ignoredSuggestions?.count ?? 0)
                    if ignored > 0 {
                        Button("恢复已忽略的 \(ignored) 条建议") {
                            book.edit { $0.hidden.removeAll(); $0.ignoredSuggestions = nil }
                        }
                    }
                }
            } else {
                PhotoAccessLink(text: "允许访问本机照片，开始整理")
            }
            if let scope = store.visibleScope {
                Section("NAS") {
                    NavigationLink("NAS 重复照片") { OrganizeBrowser(kind: .duplicates) }
                    NavigationLink("NAS 相似照片") { OrganizeBrowser(kind: .similar) }
                    NavigationLink("超大视频") {
                        ExploreHome(searchOnly: true, smartSearch: SearchPreset(text: "1GB以上 视频", mode: 1), smartScope: scope)
                    }
                    NavigationLink("未归入相册") {
                        ExploreHome(searchOnly: true, smartSearch: SearchPreset(text: "未加入相册", mode: 1), smartScope: scope)
                    }
                }
            }
        }
        .navigationTitle("整理工作台")
        .task(id: key) { await update(key) }
        .refreshable { reload += 1 }
        .onReceive(NotificationCenter.default.publisher(for: .NSCalendarDayChanged)) { _ in today = Calendar.current.startOfDay(for: .now) }
    }

    private func update(_ input: String) async {
        guard store.canRead else { report = .init(); return }
        busy = true
        issue = nil
        defer { if key == input { busy = false } }
        do {
            let records = store.insights.records, groups = store.insights.groups
            let choices = book.choices
            let photos = try await OriginalStorage.shared.measure(store.local, index: records)
            let membership = try await AlbumMembership.resolve(store.localAlbums, needed: true)
            let history = try await StudioArchive.shared.history(store.visibleScope)
            try Task.checkCancellation()
            let result = await WallComputation.run {
                try OrganizationReport.make(photos, records: records, groups: groups, membership: membership,
                                            history: history, choices: choices)
            }
            guard key == input, let result else { return }
            report = result
        } catch {
            if key == input && !Task.isCancelled { report = .init(); issue = "未能完成核对，请刷新重试。\(error.localizedDescription)" }
        }
    }
}

private struct UndoReview: View {
    @Environment(GalleryStore.self) private var store
    var body: some View {
        Button("撤销上次整理标记", systemImage: "arrow.uturn.backward") {
            store.review.undo(store.local)
        }.disabled(!store.review.canUndo)
    }
}

private struct OrganizationGroups: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let kind: String
    let groups: [ReviewSet]

    var body: some View {
        List {
            UndoReview()
            ForEach(groups.filter { !store.review.choices.hidden.contains($0.id) }) { group in
                NavigationLink { ReviewStudio(group: group) } label: { ReviewRow(group: group) }
                    .swipeActions(allowsFullSwipe: false) {
                        Button("忽略") { store.review.edit { $0.dismiss(group) } }.tint(.secondary)
                    }
            }
        }.navigationTitle(kind)
            .onChange(of: store.status) { dismiss() }
            .onChange(of: store.localGeneration) { dismiss() }
    }
}

private struct OrganizationItems: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let category: OrganizationCategory
    let photos: [LocalPhoto]
    @State private var preview: ViewerSelection?

    var body: some View {
        let ignored = store.review.choices.ignoredSuggestions
        let visible = photos.filter { item in
            guard let stamp = item.modified else { return true }
            return ignored?[category.key(item)] != stamp
        }
        List {
            Section {
                if category == .unverified {
                    Button("查看备份任务", systemImage: "externaldrive") { store.backupPage = .queue }
                }
                NavigationLink("打开照片墙，批量整理 \(visible.count) 项") {
                    AlbumPhotos(link: AlbumLink(id: "review." + category.rawValue, title: category.rawValue,
                        count: visible.count, symbol: category.icon, members: Set(visible.map { "p:" + $0.id })))
                }.disabled(visible.isEmpty)
                UndoReview()
            } footer: { Text(category.explanation) }
            ForEach(visible) { photo in
                Button {
                    let items = visible.map { GalleryItem(local: $0) }
                    guard let index = visible.firstIndex(where: { $0.id == photo.id }) else { return }
                    preview = ViewerSelection(id: items[index].id, items: items, index: index)
                } label: {
                    HStack {
                        GalleryImage(item: GalleryItem(local: photo)).frame(width: 64, height: 64).clipShape(.rect(cornerRadius: 8))
                        VStack(alignment: .leading, spacing: 4) {
                            Text(photo.date == .distantPast ? "日期未知" : photo.date.formatted())
                            let size = max(photo.originalBytes ?? 0, store.insights.records[photo.id]?.bytes ?? 0)
                            Text([photo.backed ? "已核验" : "备份未核验", size > 0 ? formatByteSize(size) : "大小未知"]
                                .joined(separator: " · ")).font(.caption).foregroundStyle(.secondary)
                        }
                        if photo.favorite { Image(systemName: "heart.fill").foregroundStyle(.pink) }
                    }
                }.buttonStyle(.plain)
                .swipeActions(allowsFullSwipe: false) {
                    if photo.modified != nil {
                        Button("忽略") { store.review.edit { $0.ignore(photo, in: category) } }.tint(.secondary)
                    }
                }
            }
        }.navigationTitle(category.rawValue)
        .fullScreenCover(item: $preview) { GalleryViewer(selection: $0, moved: { _ in }) }
        .onChange(of: store.localGeneration) { _, _ in dismiss() }
        .onChange(of: store.status) { _, _ in dismiss() }
    }
}
