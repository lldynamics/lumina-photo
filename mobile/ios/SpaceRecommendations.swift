import SwiftUI

struct SpaceRecommendations: View {
    @Environment(GalleryStore.self) private var store
    @EnvironmentObject private var work: UploadModel
    @State private var rows = [SpaceAdvice]()
    @State private var selected = Set<String>()
    @State private var checking = false
    @State private var issue: String?
    @State private var onlyVerified = false
    @State private var confirm = false
    @State private var receipts: ReviewBatch?
    @State private var preview: ViewerSelection?
    @State private var revision = ""

    private struct ReviewBatch: Identifiable {
        let id = UUID()
        let ids: Set<String>
    }

    private var key: String {
        "\(store.localGeneration)-\(store.insights.revision)-\(store.review.revision)-\(work.libraryGeneration)-\(store.canRead)"
    }

    var body: some View {
        let shown = onlyVerified ? rows.filter { $0.backup == .verified } : rows
        let chosen = shown.filter { selected.contains($0.id) }
        List {
            Section {
                if !rows.isEmpty {
                    LabeledContent("建议复核", value: "\(shown.count) 项")
                    LabeledContent("预计可释放上限", value: volume(shown))
                    Toggle("仅看有独立备份记录的项目", isOn: $onlyVerified)
                        .onChange(of: onlyVerified) { selected = [] }
                }
                NavigationLink("检查重复与画质") { InsightPanel() }
                NavigationLink("待复核列表 · \(store.review.choices.pending.count) 项") { PendingReview() }
            } footer: {
                Text("按原件大小从大到小排列，同一项只统计一次。跳过收藏、保留项和无法确认版本的项目。估算未扣除 iCloud 优化或共享存储，实际释放量可能更少。")
            }
            if checking { ProgressView("正在汇总原件大小与备份记录…") }
            else if let issue { Text(issue).foregroundStyle(.secondary) }
            else if shown.isEmpty {
                ContentUnavailableView("暂无符合条件的建议", systemImage: "checkmark.circle",
                                       description: Text(onlyVerified ? "可以关闭备份筛选。" : "完成本机分析后可复核重复、连拍、相似和画质问题。"))
            } else {
                Section("逐项确认") {
                    ForEach(shown) { row in suggestion(row) }
                }
            }
            if let error = store.review.issue { Text(error).foregroundStyle(.secondary) }
        }
        .navigationTitle("智能整理建议").navigationBarTitleDisplayMode(.inline)
        .galleryOLEDBackground()
        .task(id: key) { await update(key) }
        .safeAreaInset(edge: .bottom) {
            if !chosen.isEmpty && !checking {
                Button {
                    confirm = true
                } label: {
                    Text("复核 \(chosen.count) 项 · \(volume(chosen))").frame(maxWidth: .infinity)
                }.galleryPrimaryAction().controlSize(.large).padding().background(.bar)
                    .disabled(revision != key).accessibilityIdentifier("advice.review")
            }
        }
        .confirmationDialog("复核 \(chosen.count) 项？", isPresented: $confirm, titleVisibility: .visible) {
            Button("加入待复核") { queue(chosen, open: false) }
            Button("加入并核验备份回执") { queue(chosen, open: true) }
            Button("取消", role: .cancel) {}
        } message: {
            let unverified = chosen.filter { $0.backup != .verified }.count
            Text("其中 \(unverified) 项尚未确认独立备份。此处仅记录选择。清理前还需重新核验原件和备份，逐项确认并通过系统提示。")
        }
        .sheet(item: $receipts) { TransferView(reviewIDs: $0.ids) }
        .fullScreenCover(item: $preview) { GalleryViewer(selection: $0, moved: { _ in }) }
    }

    private func volume(_ values: [SpaceAdvice]) -> String {
        let n = values.filter { $0.bytes == 0 }.count
        if n == values.count { return values.isEmpty ? "0 B" : "大小未知" }
        let total = values.reduce(Int64(0)) { sum, value in
            let (bytes, overflow) = sum.addingReportingOverflow(value.bytes)
            return overflow ? .max : bytes
        }
        return formatByteSize(total) + (n > 0 ? "，另 \(n) 项未知" : "")
    }

    private func riskTint(_ risk: SpaceAdvice.Risk) -> Color {
        switch risk {
        case .lower: .green
        case .review: .orange
        case .high: .red
        }
    }

    private func suggestion(_ row: SpaceAdvice) -> some View {
        let riskColor = riskTint(row.risk)
        return VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 12) {
                Button {
                    let item = GalleryItem(local: row.photo)
                    preview = ViewerSelection(id: item.id, items: [item], index: 0)
                } label: {
                    GalleryImage(item: GalleryItem(local: row.photo))
                        .frame(width: 70, height: 72).clipShape(.rect(cornerRadius: 10))
                }.accessibilityLabel("预览" + row.photo.date.formatted())
                VStack(alignment: .leading, spacing: 4) {
                    Text(row.bytes > 0 ? "约 " + formatByteSize(row.bytes) : "大小未知").font(.headline)
                    Text(row.reasons.joined(separator: " · ")).font(.subheadline)
                        .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
                }
                Spacer()
                Button {
                    if !selected.insert(row.id).inserted { selected.remove(row.id) }
                } label: {
                    Image(systemName: selected.contains(row.id) ? "checkmark.circle.fill" : "circle")
                        .font(.title2).frame(minWidth: 44, minHeight: 44)
                }.accessibilityLabel("选择复核").accessibilityValue(selected.contains(row.id) ? "已选" : "未选")
                    .accessibilityIdentifier("advice.pick." + row.id)
            }.buttonStyle(.borderless)
            HStack(spacing: 6) {
                Label(row.risk.rawValue, systemImage: row.risk == .lower ? "checkmark.shield.fill" : "exclamationmark.triangle.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(riskColor)
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    .background(riskColor.opacity(0.12), in: Capsule())
                Label(row.backup.rawValue, systemImage: row.backup.icon)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(row.backup.tint)
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    .background(row.backup.tint.opacity(0.1), in: Capsule())
            }
            Text(row.caution).font(.footnote).foregroundStyle(.secondary)
            if let at = row.photo.checkedAt {
                Text("回执核验 " + at.formatted(date: .abbreviated, time: .shortened)).font(.caption).foregroundStyle(.secondary)
            }
            if store.review.choices.pending[row.id] != nil { Label("已在待复核列表", systemImage: "tray").font(.caption) }
            if let group = row.group {
                NavigationLink("比较并选择保留项") { ReviewStudio(group: group) }.font(.subheadline)
            }
        }.padding(.vertical, 5)
    }

    private func queue(_ chosen: [SpaceAdvice], open: Bool) {
        guard !checking, revision == key, !chosen.isEmpty, store.canRead else {
            issue = "图库或备份状态已变化，请重新选择。"
            return
        }
        let ids = Set(chosen.map(\.id))
        store.review.edit { choices in
            for row in chosen {
                if let modified = row.photo.modified { choices.pending[row.id] = modified }
            }
        }
        selected = []
        if open { receipts = ReviewBatch(ids: ids) }
    }

    private func update(_ token: String) async {
        checking = true
        issue = nil
        selected = []
        rows = []
        defer { if !Task.isCancelled { checking = false } }
        guard store.canRead else { issue = "需要本机照片访问权限。"; return }
        let records = store.insights.records, groups = store.insights.groups
        let choices = store.review.choices, queue = work.libraryQueue
        do {
            let photos = try await OriginalStorage.shared.measure(store.local, index: records)
            try Task.checkCancellation()
            let result = await Task.detached(priority: .userInitiated) {
                SpaceAdvice.make(photos: photos, groups: groups, records: records, choices: choices, queue: queue)
            }.value
            guard !Task.isCancelled, key == token else { return }
            rows = result
            revision = token
        } catch { if !Task.isCancelled { issue = error.localizedDescription } }
    }
}
