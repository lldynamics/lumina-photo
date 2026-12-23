import SwiftUI
import UIKit

// MARK: - Background Grace & Pause Control

private final class VerifySessionControl: @unchecked Sendable {
    private let lock = NSLock()
    private var pauseRequested = false
    private var pausedByBackground = false
    private var bgTask: UIBackgroundTaskIdentifier = .invalid

    func reset() {
        lock.withLock {
            pauseRequested = false
            pausedByBackground = false
        }
    }

    func requestStop() {
        lock.withLock { pauseRequested = true }
    }

    func state() -> (pause: Bool, background: Bool) {
        lock.withLock { (pauseRequested, pausedByBackground) }
    }

    @MainActor
    func startBackgroundGrace() {
        endBackgroundGrace()
        guard UIApplication.shared.applicationState != .background else { return }
        let id = UIApplication.shared.beginBackgroundTask(withName: "空间释放核验") { [weak self] in
            guard let self else { return }
            let active: UIBackgroundTaskIdentifier = self.lock.withLock {
                self.pauseRequested = true
                self.pausedByBackground = true
                let current = self.bgTask
                self.bgTask = .invalid
                return current
            }
            if active != .invalid {
                Task { @MainActor in UIApplication.shared.endBackgroundTask(active) }
            }
        }
        lock.withLock { bgTask = id }
    }

    @MainActor
    func endBackgroundGrace() {
        let active: UIBackgroundTaskIdentifier = lock.withLock {
            let current = bgTask
            bgTask = .invalid
            return current
        }
        if active != .invalid {
            UIApplication.shared.endBackgroundTask(active)
        }
    }
}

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
                        mediaBadge("照片", count: summary.photoCount, symbol: "photo", tint: .teal)
                    }
                    if summary.liveCount > 0 {
                        mediaBadge("实况", count: summary.liveCount, symbol: "livephoto", tint: .blue)
                    }
                    if summary.videoCount > 0 {
                        mediaBadge("视频", count: summary.videoCount, symbol: "video.fill", tint: .indigo)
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
                     ? "预计值按本次移除的原件大小计算。系统可能延后回收空间，整机可用空间的变化还受其他应用影响。"
                     : "按符合条件的原件大小估算。点击移除后将执行本机与 NAS 双盘完整 SHA-256 核验，实际回收量可能更少。")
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
                    if let url = URL(string: "photos-redirect://"), UIApplication.shared.canOpenURL(url) {
                        Button {
                            UIApplication.shared.open(url)
                        } label: {
                            Label("前往系统「照片」", systemImage: "arrow.up.forward.app")
                        }
                        .buttonStyle(.bordered)
                    }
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

    private func step(_ number: Int, _ title: String, _ detail: String) -> some View {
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

private struct SpaceReleaseSkipBreakdownView: View {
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
                            Text(group.rawValue)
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

private struct SpaceReleaseListView: View {
    let candidates: [SpaceReleaseCandidate]
    @Binding var selection: SpaceReleaseSelection
    private var selectedIDs: Set<String> { selection.selected }
    @Binding var sort: SpaceReleaseSort
    @ObservedObject var work: UploadModel

    @State private var visibleLimit = 100
    @State private var preview: ViewerSelection?

    private var sorted: [SpaceReleaseCandidate] {
        SpaceReleaseFilter(sort: sort).sortCandidates(candidates)
    }

    private var selectedBytes: Int64 {
        candidates.filter { selectedIDs.contains($0.id) }.reduce(0) { $0 + $1.bytes }
    }

    private var videoIDs: Set<String> {
        Set(candidates.filter { $0.mediaKind == .video }.map(\.id))
    }

    var body: some View {
        let ordered = sorted
        let shown = Array(ordered.prefix(visibleLimit))
        List {
            Section {
                Picker("排序方式", selection: $sort) {
                    ForEach(SpaceReleaseSort.allCases) { item in
                        Text(item.rawValue).tag(item)
                    }
                }
                HStack(spacing: 12) {
                    let allSelected = !candidates.isEmpty && selectedIDs.count == candidates.count
                    Button(allSelected ? "取消全选" : "全选（\(candidates.count)）") {
                        selection.select(allSelected ? [] : Set(candidates.map(\.id)), in: candidates)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)

                    if !videoIDs.isEmpty && videoIDs.count < candidates.count {
                        Button("仅选视频（\(videoIDs.count)）") {
                            selection.select(videoIDs, in: candidates)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                    Spacer()
                    Text("已选 \(selectedIDs.count) 项")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                LabeledContent("已选预计容量", value: formatByteSize(selectedBytes))
                    .monospacedDigit()
            } footer: {
                Text("点击缩略图可只读预览。本次进入释放中心后，调整筛选或重新扫描都会保留手动取消的勾选。")
            }

            Section("待释放项目") {
                ForEach(shown) { candidate in
                    let checked = selectedIDs.contains(candidate.id)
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
                        .accessibilityLabel(checked ? "取消勾选 \(candidate.record.receipt.label)" : "勾选 \(candidate.record.receipt.label)")

                        Button {
                            openPreview(candidate, in: ordered)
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
        .fullScreenCover(item: $preview) { selection in
            GalleryViewer(selection: selection, previewOnly: true, moved: { _ in })
                .environment(GalleryStore.shared)
                .environmentObject(work)
        }
    }

    private func openPreview(_ target: SpaceReleaseCandidate, in ordered: [SpaceReleaseCandidate]) {
        guard let idx = ordered.firstIndex(where: { $0.id == target.id }) else { return }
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

private struct SpaceReleaseVerifySummarySheet: View {
    let result: SpaceReleaseVerifyResult
    let onContinue: () -> Void
    let onCommitPassed: () -> Void
    let onCancel: () -> Void

    private var titleText: String {
        if result.pausedByBackground { return "核验已在后台暂停" }
        if result.stoppedEarly { return "已停止核验" }
        if result.passed.isEmpty { return "没有通过完整核验的项目" }
        return "完整核验已完成（部分已安全跳过）"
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
                        LabeledContent("通过核验", value: "\(result.passed.count) 项 · \(formatByteSize(result.passedBytes))")
                            .monospacedDigit()
                    }
                    if result.skippedCount > 0 {
                        LabeledContent("安全跳过", value: "\(result.skippedCount) 项")
                            .monospacedDigit()
                    }
                    if !result.remainingIDs.isEmpty {
                        LabeledContent("尚未核验", value: "\(result.remainingIDs.count) 项")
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

// MARK: - Unified Space Release Center View

struct PhotoSpaceView: View {
    @ObservedObject var work: UploadModel
    let endpoint: String
    let token: String
    let initialFilter: SpaceReleaseFilter?
    let presetTitle: String?

    @Environment(\.scenePhase) private var phase
    @State private var filter: SpaceReleaseFilter
    @State private var scan: SpaceReleaseScanResult?
    @State private var selection = SpaceReleaseSelection()
    private var selectedIDs: Set<String> { selection.selected }
    @State private var finishedSummary: PhotoSpaceSummary?
    @State private var outcome: String?
    @State private var guideExpanded = false

    @State private var scanJob: Task<Void, Never>?
    @State private var scanToken = UUID()
    @State private var scanDone = 0
    @State private var scanTotal = 0

    @State private var verifyJob: Task<Void, Never>?
    @State private var verifyToken = UUID()
    @State private var verifyProgress: SpaceReleaseVerifyProgress?
    @State private var pendingVerifyResult: SpaceReleaseVerifyResult?
    @State private var showVerifySummarySheet = false
    @State private var verifySheetActionTaken = false
    @State private var confirmStartVerify = false
    @State private var committing = false
    @State private var sessionControl = VerifySessionControl()

    init(
        work: UploadModel,
        endpoint: String,
        token: String,
        initialFilter: SpaceReleaseFilter? = nil,
        presetTitle: String? = nil
    ) {
        self.work = work
        self.endpoint = endpoint
        self.token = token
        self.initialFilter = initialFilter
        self.presetTitle = presetTitle
        _filter = State(initialValue: SpaceReleasePreferences.loadDefaultFilter(preset: initialFilter))
    }

    private var isBusy: Bool { scanJob != nil || verifyJob != nil || committing }

    private var selectedCandidates: [SpaceReleaseCandidate] {
        guard let scan else { return [] }
        return scan.candidates.filter { selectedIDs.contains($0.id) }
    }

    private var selectedBytes: Int64 {
        selectedCandidates.reduce(0) { $0 + $1.bytes }
    }

    private var previewSummary: PhotoSpaceSummary? {
        guard let scan else { return nil }
        return PhotoSpaceSummary(scan: scan, selectedIDs: selectedIDs)
    }

    private var filterScanKey: String {
        "\(filter.retention.rawValue)-\(filter.keepFavorites)-\(filter.media.rawValue)-\(filter.minBytes.rawValue)-\(filter.year ?? -1)"
    }

    var body: some View {
        List {
            Section {
                if let vp = verifyProgress, verifyJob != nil {
                    VStack(alignment: .leading, spacing: 10) {
                        Label("正在执行端到端 SHA-256 核验", systemImage: "checkmark.shield")
                            .font(.headline)
                        if vp.total > 0 {
                            ProgressView(value: Double(vp.done), total: Double(vp.total))
                            HStack {
                                Text("\(vp.done) / \(vp.total) 项").monospacedDigit()
                                Spacer()
                                Text("已通过 \(vp.passed) 项 · \(formatByteSize(vp.passedBytes))")
                                    .monospacedDigit()
                                    .foregroundStyle(.teal)
                            }
                            .font(.caption)
                            if vp.skipped > 0 {
                                Text("已安全跳过 \(vp.skipped) 项").font(.caption).foregroundStyle(.secondary)
                            }
                        } else {
                            ProgressView()
                        }
                        if !vp.currentLabel.isEmpty {
                            Text("当前：\(vp.currentLabel)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                    .padding(.vertical, 4)
                    Button("停止核验", role: .cancel) {
                        sessionControl.requestStop()
                    }
                } else if committing {
                    HStack(spacing: 12) {
                        ProgressView()
                        Text("正在确认最终版本并请求系统移除…").font(.subheadline)
                    }
                    .padding(.vertical, 6)
                } else if scanJob != nil {
                    VStack(alignment: .leading, spacing: 10) {
                        Label("正在快速扫描备份记录与 NAS 状态", systemImage: "magnifyingglass")
                            .font(.headline)
                        if scanTotal > 0 {
                            ProgressView(value: Double(scanDone), total: Double(scanTotal))
                            Text("\(scanDone) / \(scanTotal)").font(.caption.monospacedDigit())
                        } else {
                            ProgressView()
                        }
                    }
                    .padding(.vertical, 4)
                    Button("取消扫描", role: .cancel) { scanJob?.cancel() }
                } else if let finishedSummary {
                    PhotoSpaceCapacity(summary: finishedSummary)
                    if !finishedSummary.skipBuckets.isEmpty {
                        SpaceReleaseSkipBreakdownView(buckets: finishedSummary.skipBuckets)
                    }
                    Button("返回重新扫描剩余项目") {
                        self.finishedSummary = nil
                        runScan()
                    }
                } else if let summary = previewSummary, let scan {
                    PhotoSpaceCapacity(summary: summary)
                    if !scan.candidates.isEmpty {
                        NavigationLink {
                            SpaceReleaseListView(
                                candidates: scan.candidates,
                                selection: $selection,
                                sort: $filter.sort,
                                work: work
                            )
                        } label: {
                            HStack {
                                Label("查看并调整待释放清单", systemImage: "checklist")
                                Spacer()
                                Text("已选 \(selectedIDs.count) / \(scan.candidates.count)")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .accessibilityIdentifier("backup.spaceList")
                    }
                    if !scan.skipBuckets.isEmpty {
                        SpaceReleaseSkipBreakdownView(buckets: scan.skipBuckets)
                    }
                } else if let outcome {
                    Text(outcome).accessibilityIdentifier("backup.spaceResult")
                }
            } header: {
                Text("释放概览")
            } footer: {
                if let host = URL(string: endpoint)?.host {
                    Text("备份目标  " + host)
                }
            }

            if let outcome, previewSummary != nil || finishedSummary != nil {
                Section {
                    Label(outcome, systemImage: "exclamationmark.triangle")
                        .font(.footnote)
                        .foregroundStyle(.orange)
                }
            }

            Section {
                Picker("保护最近", selection: $filter.retention) {
                    ForEach(SpaceReleaseRetention.allCases) { item in
                        Text(item.title).tag(item)
                    }
                }
                .disabled(isBusy)

                Toggle(isOn: $filter.keepFavorites) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("保留收藏项目")
                        Text("默认开启；关闭后收藏的照片与视频也可纳入释放。").font(.caption).foregroundStyle(.secondary)
                    }
                }
                .disabled(isBusy)

                Picker("媒体类型", selection: $filter.media) {
                    ForEach(SpaceReleaseMediaFilter.allCases) { item in
                        Text(item.rawValue).tag(item)
                    }
                }
                .pickerStyle(.segmented)
                .disabled(isBusy)

                Picker("最小体积", selection: $filter.minBytes) {
                    ForEach(SpaceReleaseSizeFilter.allCases) { item in
                        Text(item.title).tag(item)
                    }
                }
                .disabled(isBusy)

                if let years = scan?.availableYears, !years.isEmpty {
                    Picker("拍摄年份", selection: $filter.year) {
                        Text("全部年份").tag(Optional<Int>.none)
                        ForEach(years, id: \.self) { year in
                            Text("\(String(year)) 年").tag(Optional(year))
                        }
                    }
                    .disabled(isBusy)
                }

                if filter.media != .videos || filter.minBytes != .mb100 {
                    Button {
                        filter.media = .videos
                        filter.minBytes = .mb100
                        filter.year = nil
                    } label: {
                        Label("快速筛选超大视频（≥ 100 MB）", systemImage: "film.stack")
                    }
                    .disabled(isBusy)
                }
            } header: {
                Text("保护与筛选规则")
            } footer: {
                Text(filter.retention == .unlimited
                     ? "已关闭保留期保护（仅本次生效，下次进入将恢复已保存的安全保留期）。"
                     : "开启保留期时会自动保护拍摄日期不明的原件。已编辑、RAW、连拍、隐藏与仅存于 iCloud 的项目始终跳过。")
            }

            RecentlyDeletedGuide(expanded: $guideExpanded)

            Section {
                DisclosureGroup("核验安全说明") {
                    Text("仅纳入未编辑普通照片、完整实况照片与未编辑视频（MOV/MP4）。已编辑、RAW 组合、连拍、隐藏及仅存于 iCloud 的原件永不自动移除。")
                    Text("释放前必须满足：本机实时 SHA-256 与回执一致、NAS 主存储与独立挂载备份盘双盘 SHA-256 核验通过、且已配置的网页入库已完成。测试接收器与单盘永不授予清理资格。")
                }
                .font(.subheadline)
                if !isBusy {
                    Button("重新扫描") {
                        finishedSummary = nil
                        runScan()
                    }
                    .disabled(work.running)
                }
            }
        }
        .galleryOLEDBackground()
        .navigationTitle(presetTitle ?? "空间释放中心")
        .safeAreaInset(edge: .bottom) {
            if !isBusy, finishedSummary == nil, !selectedIDs.isEmpty {
                Button(role: .destructive) {
                    confirmStartVerify = true
                } label: {
                    Text("核验并移除 \(selectedIDs.count) 项（约 \(formatByteSize(selectedBytes))）")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent).tint(.red).controlSize(.large)
                .padding().background(.bar)
                .disabled(work.running)
                .accessibilityIdentifier("backup.releasePhotos")
            }
        }
        .alert("开始完整核验并移除 \(selectedIDs.count) 项原件？", isPresented: $confirmStartVerify) {
            Button("取消", role: .cancel) {}
            Button("核验并移除", role: .destructive) {
                startVerification(resuming: nil)
            }
        } message: {
            Text("预计释放约 \(formatByteSize(selectedBytes))。系统将先对所选项执行本机与 NAS 双盘 SHA-256 核验；全部通过后拉起系统删除确认，若有仅在 iCloud 或状态变化的项会自动安全跳过并先向你汇报。NAS 原件保留。")
        }
        .sheet(isPresented: $showVerifySummarySheet, onDismiss: {
            if !verifySheetActionTaken && pendingVerifyResult != nil {
                pendingVerifyResult = nil
                outcome = "已取消本次清理，未移除原件。"
            }
        }) {
            if let result = pendingVerifyResult {
                SpaceReleaseVerifySummarySheet(
                    result: result,
                    onContinue: {
                        verifySheetActionTaken = true
                        showVerifySummarySheet = false
                        startVerification(resuming: result)
                    },
                    onCommitPassed: {
                        verifySheetActionTaken = true
                        showVerifySummarySheet = false
                        commitResult(result)
                    },
                    onCancel: {
                        verifySheetActionTaken = true
                        showVerifySummarySheet = false
                        pendingVerifyResult = nil
                        outcome = "已取消本次清理，未移除原件。"
                    }
                )
            }
        }
        .onAppear {
            if scanJob == nil && verifyJob == nil && scan == nil && finishedSummary == nil && outcome == nil {
                runScan()
            }
        }
        .onDisappear {
            scanJob?.cancel()
            verifyJob?.cancel()
            sessionControl.endBackgroundGrace()
        }
        .onChange(of: filterScanKey) { _, _ in
            SpaceReleasePreferences.record(filter)
            guard verifyJob == nil && !committing else { return }
            finishedSummary = nil
            runScan()
        }
        .onChange(of: filter.sort) { _, _ in
            SpaceReleasePreferences.record(filter)
        }
        .onChange(of: phase) { _, newPhase in
            if newPhase == .background {
                // Stage 1 scan is fast and stateless: cancel immediately in background.
                scanJob?.cancel()
                // Stage 2 verify stays alive briefly under beginBackgroundTask grace;
                // expiration handler sets pauseRequested cleanly without dropping progress.
            } else if newPhase == .active {
                if pendingVerifyResult != nil && !showVerifySummarySheet && verifyJob == nil && !committing {
                    verifySheetActionTaken = false
                    showVerifySummarySheet = true
                }
            }
        }
    }

    private func runScan() {
        let previous = scanJob
        previous?.cancel()
        // A cancelled rescan must never expose the previous filter's release action.
        scan = nil
        pendingVerifyResult = nil
        selection.refresh([])
        let token = UUID()
        scanToken = token
        outcome = nil
        scanDone = 0
        scanTotal = 0
        let currentFilter = filter
        scanJob = Task { @MainActor in
            defer { if scanToken == token { scanJob = nil } }
            await previous?.value
            guard !Task.isCancelled, scanToken == token else { return }
            do {
                let client = try NASClient(endpoint: endpoint, token: self.token)
                let result = try await work.scanSpaceRelease(client: client, filter: currentFilter) { done, total in
                    guard scanToken == token else { return }
                    scanDone = done
                    scanTotal = total
                }
                guard !Task.isCancelled, scanToken == token else { return }
                scan = result
                selection.refresh(result.candidates)
            } catch is CancellationError {
                if scanToken == token && scan == nil { outcome = "扫描已取消。" }
            } catch {
                guard scanToken == token else { return }
                scan = nil
                outcome = error.localizedDescription
            }
        }
    }

    private func startVerification(resuming prior: SpaceReleaseVerifyResult?) {
        guard let scan, !isBusy, !selectedIDs.isEmpty else { return }
        let token = UUID()
        verifyToken = token
        outcome = nil
        pendingVerifyResult = nil
        sessionControl.reset()
        sessionControl.startBackgroundGrace()
        let control = sessionControl
        let idsToVerify = selectedIDs
        let activeSort = filter.sort
        verifyJob = Task { @MainActor in
            defer {
                if verifyToken == token {
                    verifyJob = nil
                    verifyProgress = nil
                }
                control.endBackgroundGrace()
            }
            do {
                let client = try NASClient(endpoint: endpoint, token: self.token)
                let result = try await work.verifySpaceRelease(
                    client: client,
                    scan: scan,
                    selectedIDs: idsToVerify,
                    priorPassed: prior?.passed ?? [],
                    priorSkipped: prior?.skippedBuckets ?? [],
                    priorRemainingIDs: prior?.remainingIDs,
                    sort: activeSort,
                    shouldPause: { control.state() },
                    progress: { p in
                        guard verifyToken == token else { return }
                        verifyProgress = p
                    }
                )
                guard !Task.isCancelled, verifyToken == token else { return }
                if result.allPassed && phase == .active {
                    // 100% passed in foreground -> proceed directly to system deletion confirmation.
                    commitResult(result)
                } else if result.stoppedEarly && result.passed.isEmpty && !result.pausedByBackground {
                    outcome = "核验已停止，未移除任何原件。"
                } else {
                    pendingVerifyResult = result
                    if phase == .active {
                        verifySheetActionTaken = false
                        showVerifySummarySheet = true
                    }
                }
            } catch is CancellationError {
                if verifyToken == token { outcome = "核验已取消，未移除任何原件。" }
            } catch {
                if verifyToken == token { outcome = error.localizedDescription }
            }
        }
    }

    private func commitResult(_ result: SpaceReleaseVerifyResult) {
        guard !committing else { return }
        pendingVerifyResult = nil
        guard let scan, scan.generation == result.generation, scan.scope == result.scope,
              result.requestedCount == selectedIDs.count,
              result.passed.allSatisfy({ selectedIDs.contains($0.id) }) else {
            outcome = "待释放清单已变化，请重新核验。"
            return
        }
        committing = true
        outcome = nil
        Task { @MainActor in
            defer { committing = false }
            do {
                let client = try NASClient(endpoint: endpoint, token: token)
                let plan = try await work.commitSpaceRelease(client: client, result: result)
                let summary = PhotoSpaceSummary(
                    plan,
                    stage: .finished,
                    precheckUsed: scan.precheckUsed,
                    stoppedEarly: result.stoppedEarly
                )
                finishedSummary = summary
                selection.refresh([])
                if summary.moved { guideExpanded = true }
            } catch is CancellationError {
                outcome = "系统删除已取消，未移除任何原件。"
            } catch {
                outcome = error.localizedDescription
            }
        }
    }
}
