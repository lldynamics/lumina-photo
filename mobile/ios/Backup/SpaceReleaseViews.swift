import SwiftUI
import UIKit

// MARK: - Capacity Summary Card

struct PhotoSpaceCapacity: View {
    let summary: PhotoSpaceSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 5) {
                Label {
                    Text(summary.title)
                } icon: {
                    Image(systemName: summary.count == 0 ? "photo.on.rectangle" : "checkmark.shield.fill")
                        .foregroundStyle(.tint)
                }
                .font(.headline)
                Text(summary.detail).font(.subheadline).foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("backup.spaceResult")

            if summary.count > 0 {
                HStack(spacing: 8) {
                    if summary.photoCount > 0 {
                        mediaBadge(String(localized: "照片"), count: summary.photoCount, symbol: "photo", tint: .teal)
                    }
                    if summary.liveCount > 0 {
                        mediaBadge(String(localized: "实况"), count: summary.liveCount, symbol: "livephoto", tint: .blue)
                    }
                    if summary.videoCount > 0 {
                        mediaBadge(String(localized: "视频"), count: summary.videoCount, symbol: "video.fill", tint: .indigo)
                    }
                }
            }

            Divider()

            ViewThatFits(in: .horizontal) {
                HStack(alignment: .top, spacing: 24) {
                    estimate.fixedSize(horizontal: true, vertical: false)
                    Spacer(minLength: 0)
                    actual.fixedSize(horizontal: true, vertical: false)
                    Spacer(minLength: 0)
                }
                VStack(alignment: .leading, spacing: 14) {
                    estimate
                    actual
                }
            }

            if summary.stage == .preview && !summary.precheckUsed && summary.totalMatchedCount > 0 {
                Label("当前 NAS 接收端版本不支持快速预检，点击移除时将执行完整双盘核验。", systemImage: "info.circle")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }

            if summary.count > 0 {
                Text(summary.moved
                     ? String(localized: "预计值按本次移除的原件大小计算。系统可能延后回收空间，整机可用空间的变化还受其他应用影响。")
                     : String(localized: "按符合条件的原件大小估算。点击移除后将执行本机与 NAS 双盘完整 SHA-256 核验，实际回收量可能更少。"))
                    .font(.footnote).foregroundStyle(.secondary)
                if !summary.moved {
                    Label("开启 iCloud 照片后，删除会同步到 iCloud 和其他设备。", systemImage: "icloud")
                        .font(.footnote.weight(.medium))
                }
            }
        }
        .padding(.vertical, 6)
    }

    private func mediaBadge(_ title: String, count: Int, symbol: String, tint: Color) -> some View {
        Label("\(title) \(count)", systemImage: symbol)
            .font(.caption.weight(.medium).monospacedDigit())
            .foregroundStyle(tint)
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(tint.opacity(0.12), in: Capsule())
    }

    private var estimate: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text("预计释放容量").font(.subheadline).foregroundStyle(.secondary)
            Text(formatByteSize(summary.estimatedBytes)).font(.title.bold().monospacedDigit())
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("backup.spaceEstimate")
    }

    private var actual: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text("实际释放容量").font(.subheadline).foregroundStyle(.secondary)
            Text(summary.actualStatus).font(.title3.weight(.semibold))
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("backup.spaceActual")
    }
}

// MARK: - Recently Deleted Guide

struct RecentlyDeletedGuide: View {
    @Binding var expanded: Bool
    private var device: String { UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone" }

    var body: some View {
        Section {
            DisclosureGroup(isExpanded: $expanded) {
                VStack(alignment: .leading, spacing: 14) {
                    step(1, "打开系统「照片」", "在「精选集」或侧边栏的「更多项目」中找到「最近删除」，按提示解锁。")
                    step(2, "只选择本次移除的项目", "点「选择」并逐项核对，再点「更多」→「删除」并确认。不确定时请保留，或选择「恢复」。")
                    Label {
                        Text("永久删除后无法从相册恢复。请勿点「全部删除」，以免误删其他照片或视频。")
                    } icon: {
                        Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                    }
                    .font(.footnote.weight(.medium))
                    step(3, "查看设备储存空间", "前往「设置」→「通用」→「\(device) 储存空间」。这里只显示整机用量，更新可能有延迟。")
                }
                .font(.subheadline).padding(.vertical, 6)
                .fixedSize(horizontal: false, vertical: true)
            } label: {
                Label("如何处理「最近删除」", systemImage: "trash")
                    .font(.headline)
            }
            .accessibilityIdentifier("backup.spaceGuide")
        } footer: {
            Text("项目通常会在「最近删除」保留 30 天，期间可以恢复。无需立即腾出空间时，等系统自动删除即可。")
        }
    }

    private func step(_ number: Int, _ title: LocalizedStringKey, _ detail: LocalizedStringKey) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "\(number).circle.fill").foregroundStyle(.tint)
                .font(.title3).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(title).fontWeight(.semibold)
                Text(detail).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Skip Breakdown Disclosure

struct SpaceReleaseSkipBreakdownView: View {
    let buckets: [SpaceReleaseSkipBucket]
    @State private var expanded = false

    private var totalCount: Int { buckets.reduce(0) { $0 + $1.count } }
    private var totalBytes: Int64 { buckets.reduce(0) { $0 + $1.bytes } }

    var body: some View {
        if !buckets.isEmpty {
            DisclosureGroup(isExpanded: $expanded) {
                ForEach(SpaceReleaseSkipGroup.allCases) { group in
                    let items = buckets.filter { $0.reason.group == group }
                    if !items.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(LocalizedStringKey(group.rawValue))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                                .padding(.top, 4)
                            ForEach(items) { bucket in
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack {
                                        Text(bucket.reason.title)
                                            .font(.subheadline.weight(.medium))
                                        Spacer()
                                        Text("\(bucket.count) 项 · \(formatByteSize(bucket.bytes))")
                                            .font(.caption.monospacedDigit())
                                            .foregroundStyle(.secondary)
                                    }
                                    Text(bucket.reason.detail)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                .padding(.vertical, 2)
                            }
                        }
                    }
                }
            } label: {
                HStack {
                    Label("跳过原因明细", systemImage: "line.3.horizontal.decrease.circle")
                    Spacer()
                    Text("\(totalCount) 项 · \(formatByteSize(totalBytes))")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
            .accessibilityIdentifier("backup.spaceSkipBreakdown")
        }
    }
}

// MARK: - Selectable Candidate List

struct SpaceReleaseListView: View {
    let selection: SpaceReleaseSelection
    @Binding var sort: SpaceReleaseSort
    @ObservedObject var work: UploadModel

    @State private var visibleLimit = 100
    @State private var preview: ViewerSelection?

    var body: some View {
        let ordered = selection.ordered
        let videoIDs = selection.videoIDs
        let totals = selection.totals
        List {
            Section {
                Picker("排序方式", selection: $sort) {
                    ForEach(SpaceReleaseSort.allCases) { item in
                        Text(LocalizedStringKey(item.rawValue)).tag(item)
                    }
                }
                .pickerStyle(.menu)
                .accessibilityIdentifier("backup.spaceSort")
                HStack(spacing: 12) {
                    let allSelected = !ordered.isEmpty && totals.count == ordered.count
                    Button(allSelected ? String(localized: "取消全选") : String(localized: "全选（\(ordered.count)）")) {
                        selection.select(allSelected ? [] : Set(ordered.map(\.id)))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .accessibilityIdentifier("backup.spaceSelectAll")

                    if !videoIDs.isEmpty && videoIDs.count < ordered.count {
                        Button("仅选视频（\(videoIDs.count)）") {
                            selection.select(videoIDs)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .accessibilityIdentifier("backup.spaceSelectVideos")
                    }
                    Spacer()
                    Text("已选 \(totals.count) 项")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("backup.spaceSelectionCount")
                }
                LabeledContent("已选预计容量", value: formatByteSize(totals.bytes))
                    .monospacedDigit()
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("已选预计容量")
                    .accessibilityValue(formatByteSize(totals.bytes))
                    .accessibilityIdentifier("backup.spaceSelectionBytes")
            } footer: {
                Text("点击缩略图可只读预览。本次进入释放中心后，调整筛选或重新扫描都会保留手动取消的勾选。")
            }

            Section("待释放项目") {
                ForEach(ordered.prefix(visibleLimit)) { candidate in
                    let checked = selection.selected.contains(candidate.id)
                    HStack(spacing: 12) {
                        Button {
                            selection.toggle(candidate.id)
                        } label: {
                            Image(systemName: checked ? "checkmark.circle.fill" : "circle")
                                .font(.title3)
                                .foregroundStyle(checked ? Color.accentColor : Color.secondary)
                                .frame(width: 44, height: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(checked ? String(localized: "取消勾选 \(candidate.record.receipt.label)") : String(localized: "勾选 \(candidate.record.receipt.label)"))

                        Button {
                            openPreview(candidate)
                        } label: {
                            ZStack(alignment: .bottomTrailing) {
                                AssetThumbnailView(assetID: candidate.id)
                                if candidate.mediaKind == .video {
                                    Text(formatDuration(candidate.duration))
                                        .font(.caption2.weight(.semibold).monospacedDigit())
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 4)
                                        .padding(.vertical, 1)
                                        .background(.black.opacity(0.65), in: RoundedRectangle(cornerRadius: 4))
                                        .padding(2)
                                } else if candidate.mediaKind == .livePhoto {
                                    Image(systemName: "livephoto")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(.white)
                                        .padding(3)
                                        .background(.black.opacity(0.55), in: Circle())
                                        .padding(2)
                                }
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("预览 \(candidate.record.receipt.label)")

                        VStack(alignment: .leading, spacing: 3) {
                            Text(candidate.record.receipt.label)
                                .font(.subheadline.weight(.medium))
                                .lineLimit(1)
                            HStack(spacing: 6) {
                                Text(formatByteSize(candidate.bytes))
                                    .font(.caption.weight(.semibold).monospacedDigit())
                                    .foregroundStyle(.primary)
                                if let date = candidate.createdAt {
                                    Text(date.formatted(date: .abbreviated, time: .omitted))
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                if candidate.favorite {
                                    Image(systemName: "heart.fill")
                                        .font(.caption2)
                                        .foregroundStyle(.pink)
                                }
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.vertical, 2)
                }

                if ordered.count > visibleLimit {
                    Button("加载更多（剩余 \(ordered.count - visibleLimit) 项）") {
                        visibleLimit += 100
                    }
                    .font(.subheadline)
                }
            }
        }
        .galleryOLEDBackground()
        .navigationTitle("待释放清单")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: sort) { await selection.reorder(sort) }
        .fullScreenCover(item: $preview) { selection in
            GalleryViewer(selection: selection, previewOnly: true, moved: { _ in })
                .environment(GalleryStore.shared)
                .environmentObject(work)
        }
    }

    private func openPreview(_ target: SpaceReleaseCandidate) {
        guard let idx = selection.index(of: target.id) else { return }
        let ordered = selection.ordered
        let start = max(0, idx - 30)
        let end = min(ordered.count, idx + 31)
        let slice = Array(ordered[start..<end])
        let items = slice.map { candidate -> GalleryItem in
            let photo = LocalPhoto(
                id: candidate.id,
                date: candidate.createdAt ?? .distantPast,
                modified: candidate.record.modificationTime,
                video: candidate.mediaKind == .video,
                live: candidate.mediaKind == .livePhoto,
                duration: candidate.duration,
                favorite: candidate.favorite,
                uploaded: true,
                backed: candidate.precheckVerified,
                originalBytes: candidate.bytes
            )
            return GalleryItem(local: photo)
        }
        let localIndex = idx - start
        preview = ViewerSelection(id: items[localIndex].id, items: items, index: localIndex)
    }

    private func formatDuration(_ seconds: Double) -> String {
        let total = max(0, Int(seconds.rounded()))
        let h = total / 3600
        let m = (total % 3600) / 60
        let s = total % 60
        if h > 0 { return String(format: "%d:%02d:%02d", h, m, s) }
        return String(format: "%d:%02d", m, s)
    }
}

// MARK: - Partial / Paused Verification Confirmation Sheet

struct SpaceReleaseVerifySummarySheet: View {
    let result: SpaceReleaseVerifyResult
    let onContinue: () -> Void
    let onCommitPassed: () -> Void
    let onCancel: () -> Void

    private var titleText: String {
        if result.pausedByBackground { return String(localized: "核验已在后台暂停") }
        if result.stoppedEarly { return String(localized: "已停止核验") }
        if result.passed.isEmpty { return String(localized: "没有通过完整核验的项目") }
        return String(localized: "完整核验已完成（部分已安全跳过）")
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(titleText).font(.headline)
                        if result.stoppedEarly && !result.remainingIDs.isEmpty {
                            Text("已核验通过 \(result.passed.count) 项（约 \(formatByteSize(result.passedBytes))），另有 \(result.remainingIDs.count) 项尚未核验。")
                                .font(.subheadline).foregroundStyle(.secondary)
                        } else if !result.passed.isEmpty {
                            Text("共核验通过 \(result.passed.count) 项（约 \(formatByteSize(result.passedBytes))），已安全跳过 \(result.skippedCount) 项。")
                                .font(.subheadline).foregroundStyle(.secondary)
                        } else {
                            Text("本次所选项目均未通过最终核验，未删除任何原件。")
                                .font(.subheadline).foregroundStyle(.secondary)
                        }
                    }
                    .padding(.vertical, 4)

                    if !result.passed.isEmpty {
                        LabeledContent(String(localized: "通过核验"), value: String(localized: "\(result.passed.count) 项 · \(formatByteSize(result.passedBytes))"))
                            .monospacedDigit()
                    }
                    if result.skippedCount > 0 {
                        LabeledContent(String(localized: "安全跳过"), value: String(localized: "\(result.skippedCount) 项"))
                            .monospacedDigit()
                    }
                    if !result.remainingIDs.isEmpty {
                        LabeledContent(String(localized: "尚未核验"), value: String(localized: "\(result.remainingIDs.count) 项"))
                            .monospacedDigit()
                    }
                }

                if !result.skippedBuckets.isEmpty {
                    Section("核验跳过原因") {
                        ForEach(result.skippedBuckets) { bucket in
                            VStack(alignment: .leading, spacing: 3) {
                                HStack {
                                    Text(bucket.reason.title).font(.subheadline.weight(.medium))
                                    Spacer()
                                    Text("\(bucket.count) 项 · \(formatByteSize(bucket.bytes))")
                                        .font(.caption.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                }
                                Text(bucket.reason.detail).font(.caption).foregroundStyle(.secondary)
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }

                Section {
                    if !result.remainingIDs.isEmpty {
                        Button {
                            onContinue()
                        } label: {
                            Label("继续核验剩余 \(result.remainingIDs.count) 项", systemImage: "play.circle.fill")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                    }
                    if !result.passed.isEmpty {
                        Button(role: .destructive) {
                            onCommitPassed()
                        } label: {
                            Label("仅移除已核验的 \(result.passed.count) 项（约 \(formatByteSize(result.passedBytes))）", systemImage: "trash")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(.red)
                    }
                    Button("取消本次清理", role: .cancel) {
                        onCancel()
                    }
                    .frame(maxWidth: .infinity)
                } footer: {
                    if !result.passed.isEmpty {
                        Text("移除前将再次确认本地未改动与 NAS 备份盘在线，仅将通过项移入「最近删除」。开启 iCloud 照片时删除会同步到其他设备。")
                    }
                }
            }
            .navigationTitle("核验结果确认")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { onCancel() }
                }
            }
        }
    }
}

// MARK: - Space release progress

struct SpaceReleaseProgressView: View {
    enum Phase {
        case scan(SpaceReleaseScanProgress)
        case verify(SpaceReleaseVerifyProgress?)
        case commit(SpaceReleaseCommitProgress)
    }

    let phase: Phase

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            switch phase {
            case .scan(let scan):
                scanProgress(scan)
            case .verify(let verification):
                Label("核验双盘备份", systemImage: "checkmark.shield").font(.headline)
                if let verification {
                    verificationProgress(verification)
                } else {
                    ProgressView("正在确认备份目标…")
                }
            case .commit(let confirmation):
                Label("最终确认", systemImage: "checklist").font(.headline)
                confirmationProgress(confirmation)
            }
        }
        .font(.subheadline.monospacedDigit())
        .fixedSize(horizontal: false, vertical: true)
        .padding(.vertical, 4)
    }

    // Counts only describe the named operation. While awaiting the next
    // stage, never leave a full progress bar above an unfinished scan.
    @ViewBuilder private func meter(_ done: Int, of total: Int) -> some View {
        if done > 0 && done < total {
            ProgressView(value: Double(done), total: Double(total))
        } else {
            ProgressView()
        }
    }

    @ViewBuilder private func scanProgress(_ scan: SpaceReleaseScanProgress) -> some View {
        switch scan {
        case .connecting:
            ProgressView("正在连接备份目标…")
        case let .local(read, checked, total, eligible):
            Label("读取备份记录", systemImage: "doc.text.magnifyingglass").font(.headline)
            Text("已读取 \(read) / \(total) 条")
            Label("检查本机原件", systemImage: "photo.on.rectangle").font(.headline)
            Text("已检查 \(checked) / \(total) 项")
            meter(checked, of: total)
            Text("符合条件 \(eligible) 项，已排除 \(checked - eligible) 项")
        case let .precheck(done, total):
            Label("检查 NAS 状态", systemImage: "externaldrive").font(.headline)
            Text("预检查主存储和独立备份")
            meter(done, of: total)
            Text("已检查 \(done) 项，剩余 \(total - done) 项")
        case let .receipts(done, total):
            Label("检查 NAS 状态", systemImage: "externaldrive").font(.headline)
            Text("查询入库回执")
            meter(done, of: total)
            Text("已查询 \(done) 份，剩余 \(total - done) 份")
        case .finishing:
            ProgressView("正在复查备份目标并整理清单…")
        }
    }

    @ViewBuilder private func verificationProgress(_ value: SpaceReleaseVerifyProgress) -> some View {
        Text("SHA-256 核验 · 已处理 \(value.done) / \(value.total) 项")
        if value.done < value.total {
            meter(value.done, of: value.total)
            TimelineView(.periodic(from: .now, by: 1)) { _ in
                if let estimate = value.estimate() {
                    let rate = Int64(exactly: estimate.bytesPerSecond.rounded()) ?? Int64.max
                    Text("核验速度 \(formatByteSize(max(1, rate)))/秒，预计剩余 \(duration(estimate.seconds))")
                        .accessibilityIdentifier("backup.verifyEstimate")
                } else {
                    let seconds = value.startedAt.duration(to: .now).components.seconds
                    Text("已用 \(duration(Int(max(0, seconds))))，正在估算速度和剩余时间…")
                }
            }
        } else {
            ProgressView("正在复查备份目标…")
        }
        Text("已通过 \(value.passed) 项 · \(formatByteSize(value.passedBytes))")
            .foregroundStyle(.tint)
        if value.skipped > 0 {
            Text("已安全跳过 \(value.skipped) 项").foregroundStyle(.secondary)
        }
        if !value.currentLabel.isEmpty {
            Text("当前：\(value.currentLabel)").font(.caption).foregroundStyle(.secondary)
                .lineLimit(1).truncationMode(.middle)
        }
    }

    private func duration(_ seconds: Int) -> String {
        if seconds >= 3600 { return String(localized: "\(seconds / 3600) 小时 \(seconds / 60 % 60) 分") }
        if seconds >= 60 { return String(localized: "\(seconds / 60) 分 \(seconds % 60) 秒") }
        return String(localized: "\(seconds) 秒")
    }

    @ViewBuilder private func confirmationProgress(_ confirmation: SpaceReleaseCommitProgress) -> some View {
        switch confirmation {
        case .checkingTarget:
            ProgressView("正在复查 NAS 备份盘…")
        case let .verifying(batch, batches, done, total):
            Text("正在核验第 \(batch) / \(batches) 批")
            meter(done, of: total)
            Text("已核验 \(done) 项，剩余 \(total - done) 项")
        case .checkingOriginals(let count):
            ProgressView("正在复查备份目标和 \(count) 项本机原件…")
        case .systemConfirmation(let count):
            ProgressView("等待系统确认移除 \(count) 项原件…")
        case .refreshing:
            ProgressView("正在刷新本机图库…")
        }
    }
}
