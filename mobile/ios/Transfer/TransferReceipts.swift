import SwiftUI

// Filters live with the backup navigation stack so returning from another
// tab retains the user's review scope and pagination.
struct ReceiptDisplay {
    var minSize = 0
    var videosOnly = false
    var shotYear = 0
    var receiptFilter: ReceiptFilter = .all
    var visibleLimit = 80
}

struct TransferReceipts<ReleaseLink: View>: View {
    @ObservedObject var work: UploadModel
    @Binding var display: ReceiptDisplay
    let reviewIDs: Set<String>?
    let endpoint: String
    let token: String
    let busy: Bool
    let useClient: ((NASClient) -> Void) -> Void
    let showQueue: (QueueFilter) -> Void
    let releasePhotosLink: ReleaseLink
    @State private var receiptInfo: Receipt?
    private struct SampleBatch: Identifiable {
        let id = UUID()
        let receipts: [Receipt]
        var recovery = false
    }
    @State private var sample: SampleBatch?
    @State private var completedQuery: ReceiptQuery?
    @State private var projection = ReceiptProjection()
    @State private var projectedFailures: [FailedItem] = []
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var query: ReceiptQuery {
        ReceiptQuery(filter: display.receiptFilter, videosOnly: display.videosOnly, minSize: display.minSize,
                     shotYear: display.shotYear, reviewIDs: reviewIDs, revision: work.receiptRevision)
    }

    private func updateSummary(_ request: ReceiptQuery) async {
        if completedQuery == request { return }
        if work.running { try? await Task.sleep(for: .milliseconds(150)) }
        guard !Task.isCancelled, request == query else { return }
        let task = Task.detached(priority: .userInitiated) { [receipts = work.results, failures = work.failures] in
            let summary = try ReceiptProjection.make(receipts, query: request)
            let matching = request.reviewIDs.map { ids in failures.filter { ids.contains($0.id) } } ?? failures
            return (summary, matching)
        }
        let result = await withTaskCancellationHandler {
            try? await task.value
        } onCancel: { task.cancel() }
        guard let (summary, failures) = result, !Task.isCancelled, request == query else { return }
        projection = summary
        projectedFailures = failures
        completedQuery = request
    }

    private func rows(_ indices: [Int]) -> [Receipt] {
        guard completedQuery == query else { return [] }
        let current = work.results
        return indices.map { current[$0] }
    }

    private func recoveryScope() async throws -> TransferStore.RecoveryScope {
        let (client, status) = try await TransferAutomation.shared.resolveReceiver(endpoint: endpoint, token: token)
        let scope = client.scope(for: status)
        guard scope.stable, !status.syntheticOnly else { throw TransferError.changedTarget }
        return try TransferStore.RecoveryScope(receiver: scope.key, device: NASClient.deviceId, token: client.token)
    }

    private func forgetRecovery(_ handles: Set<String>) async throws {
        let scope = try await recoveryScope()
        guard !work.running else { throw TransferStore.ReleaseReadError.changed }
        try await Task.detached(priority: .userInitiated) { [store = work.store] in
            try store.forgetSamples(handles, scope: scope)
        }.value
    }

    private func recoveryPage(_ cursor: TransferStore.RecoveryCursor?) async throws -> TransferStore.RecoveryPage {
        let generation = work.queueGeneration
        let scope = try await recoveryScope()
        let page = try await Task.detached(priority: .userInitiated) { [store = work.store] in
            try store.recoveryPage(scope: scope, after: cursor)
        }.value
        try Task.checkCancellation()
        guard generation == work.queueGeneration, endpoint == work.queueEndpoint,
              endpoint == CredentialStore.loadEndpoint(), token == (try CredentialStore.readToken()) else {
            throw TransferError.changedTarget
        }
        return page
    }

    private func capacityMetricTile(title: String, size: String, count: Int, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            Text(size)
                .font(.subheadline.weight(.semibold).monospacedDigit())
                .foregroundStyle(count > 0 ? tint : Color.primary)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            Text("\(count) 项")
                .font(.caption2.monospacedDigit())
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(tint.opacity(count > 0 ? 0.1 : 0.05), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
    }

    var body: some View {
        let request = query
        let current = completedQuery == request
        let summary = current ? projection : ReceiptProjection()
        let capacityColumns = Array(repeating: GridItem(.flexible(), spacing: 8), count: dynamicTypeSize.isAccessibilitySize ? 1 : 2)
        return List {
            if reviewIDs == nil {
                Section("按队列与回执筛选") {
                    BackupStatusGrid(counts: work.backupCounts) { state in
                        showQueue(state)
                    } showReceipts: { stage in
                        display.minSize = 0
                        display.shotYear = 0
                        display.videosOnly = false
                        display.receiptFilter = .forStage(stage)
                    }
                    Text("队列和已载入的回执分别统计，同一原件重试时可能同时出现在两处。独立备份仍需在清理前复核。")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            if let reviewIDs {
                Section("智能整理 · 待复核 \(reviewIDs.count) 项") {
                    Button("读取并核验这些照片的回执", systemImage: "checkmark.shield") {
                        useClient { client in Task { await work.reviewReceipts(reviewIDs, client: client) } }
                    }.disabled(busy)
                    Text("仅核对当前备份目标，不上传或删除。没有回执的项目需先备份。历史缓存不能直接用于清理。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            Section {
                Button("抽样恢复备份", systemImage: "arrow.down.doc") {
                    let selected = rows(summary.scope)
                    if !selected.isEmpty { sample = SampleBatch(receipts: selected) }
                }
                    .disabled(busy || summary.scope.isEmpty).accessibilityIdentifier("backup.sample")
                Text(summary.scope.isEmpty ? "备份照片或读取历史回执后，可从独立副本抽样恢复。" : "使用临时目录核对独立副本，不影响照片和清理资格。")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            Section("历史回执") {
                if reviewIDs == nil && !endpoint.isEmpty { releasePhotosLink }
                if reviewIDs == nil && !endpoint.isEmpty {
                    Button("抽样检查释放前的备份", systemImage: "archivebox") {
                        sample = SampleBatch(receipts: [], recovery: true)
                    }.disabled(busy).accessibilityIdentifier("backup.recovery")
                }
                if !summary.historical.isEmpty {
                    Button("复核历史原件（\(summary.historical.count) 项）") {
                        let candidates = rows(summary.historical)
                        useClient { client in Task { await work.inspectHistory(candidates, client: client) } }
                    }.disabled(busy)
                    Text("只读取已下载的本机原件并核对 NAS，复核不会删除照片。").font(.footnote)
                }
                if work.hasMoreHistory {
                    Button("读取历史回执") { useClient { client in Task { await work.loadSavedReceipts(client: client) } } }.disabled(busy)
                }
            }
            Section("原件容量 · 已载入结果") {
                LazyVGrid(columns: capacityColumns, spacing: 8) {
                    capacityMetricTile(title: "已核验备份", size: summary.verifiedBytes.map { formatByteSize($0) } ?? String(localized: "未知"), count: summary.verified, tint: .green)
                    capacityMetricTile(title: "待独立备份", size: summary.pendingBytes.map { formatByteSize($0) } ?? String(localized: "未知"), count: summary.pending, tint: .orange)
                }
                .padding(.vertical, 2)
                Text("回执用于排查上传和备份状态。释放手机空间前，需在空间释放中心重新核验。").font(.footnote).foregroundStyle(.secondary)
                Picker("原件大小", selection: $display.minSize) {
                    Text("全部").tag(0)
                    ForEach([10, 100, 500, 1024], id: \.self) { size in Text("至少 \(size) MiB").tag(size) }
                }
                Picker("拍摄年份", selection: $display.shotYear) {
                    Text("全部").tag(0)
                    ForEach(projection.years, id: \.self) { year in Text(String(year)).tag(year) }
                }
                Toggle("仅视频", isOn: $display.videosOnly)
            }
            if !work.message.isEmpty { Text(work.message).font(.footnote) }
            if current {
                receiptList(summary.filtered, reviewFailures: projectedFailures)
            } else { ProgressView("正在整理回执") }
        }
        .task(id: request) { await updateSummary(request) }
        .galleryOLEDBackground()
        .sheet(item: $sample) { batch in
            let endpoint = self.endpoint, token = self.token
            BackupSampleView(receipts: batch.receipts, loadRecovery: batch.recovery ? recoveryPage : nil,
                             forgetRecovery: batch.recovery ? forgetRecovery : nil) { receipt in
                try await NASClient.restoreSample(receipt, endpoint: endpoint, token: token)
            }
        }
        .onChange(of: work.queueGeneration) { sample = nil }
        .onChange(of: token) { sample = nil }
        .onChange(of: endpoint) { sample = nil }
        .sheet(item: $receiptInfo) { receipt in
            NavigationStack {
                List {
                    let state = LibrarySignal.receipt(receipt)
                    Section("这项原件的备份进度") {
                        let cutoff = Calendar.current.date(byAdding: .day, value: -30, to: Date()) ?? Date()
                        let historical = receipt.fromLocalCache && receipt.remoteChecked != true
                        LabeledContent("1  上传接收", value: historical ? "仅有历史记录" : receipt.reused ? "NAS 已有原件" : "已上传")
                        LabeledContent("2  正式图库", value: historical ? "请重新核验" : ingestLabel(receipt.ingestStatus))
                        LabeledContent("3  独立备份", value: receipt.independentlyBacked ? "已核验" : "尚未核验")
                        LabeledContent("4  释放空间", value: receipt.releaseStatus(retainingSince: cutoff))
                    }
                    LabeledContent("上次远端核验", value: receipt.lastVerified?.formatted() ?? "无准确时间记录")
                    LabeledContent("NAS 原件", value: receipt.originalStatus)
                    Text(receipt.resourceSummary)
                        .foregroundStyle(receipt.hasCompleteInventory ? Color.secondary : .orange)
                    if receipt.hasCompleteInventory && receipt.parts.contains(where: { $0.role.hasPrefix("adjust") }) {
                        Text("已记录编辑资源。能否继续修改历史步骤，取决于原编辑应用。")
                    }
                    Text(state.advice)
                    if receipt.fromLocalCache {
                        Text("历史回执不可直接清理。请在空间释放中心复核本机原件。")
                    }
                }.navigationTitle("备份状态").navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("完成") { receiptInfo = nil } }
            }.presentationDetents([.medium, .large])
        }
        .onChange(of: display.minSize) { display.visibleLimit = 80 }
        .onChange(of: display.videosOnly) { display.visibleLimit = 80 }
        .onChange(of: display.shotYear) { display.visibleLimit = 80 }
    }

    private func receiptList(_ filteredReceipts: [Int], reviewFailures: [FailedItem]) -> some View {
        Section("核验结果（\(work.results.count) 项 · 失败 \(reviewFailures.count)）") {
            if !work.results.isEmpty || !reviewFailures.isEmpty {
                Picker("状态筛选", selection: $display.receiptFilter) {
                    ForEach(ReceiptFilter.allCases) { f in
                        Text(f.displayTitle).tag(f)
                    }
                }
                .pickerStyle(.menu)
                .onChange(of: display.receiptFilter) { _, _ in
                    display.visibleLimit = 80
                }
                if [.pendingBackup, .ingest, .ingestFailed, .unconfirmed].contains(display.receiptFilter), !filteredReceipts.isEmpty {
                    Button("重新核验此组回执（\(filteredReceipts.count) 项）") {
                        let ids = Set(rows(filteredReceipts).map(\.id))
                        useClient { client in Task { await work.refreshReceipts(client: client, limitedTo: ids) } }
                    }.disabled(busy)
                }
            }

            if display.receiptFilter == .failed {
                if reviewFailures.isEmpty {
                    Text("当前没有失败项。").font(.footnote).foregroundStyle(.secondary)
                } else {
                    ForEach(Array(reviewFailures.prefix(display.visibleLimit))) { failure in
                        HStack(alignment: .top, spacing: 10) {
                            AssetThumbnailView(assetID: failure.id)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(failure.label).font(.subheadline.weight(.medium))
                                Text(failure.reason).font(.caption).foregroundStyle(.red)
                            }
                        }
                    }
                    if reviewFailures.count > display.visibleLimit { Button("加载更多失败项") { display.visibleLimit += 100 } }
                }
            } else {
                let shown = rows(Array(filteredReceipts.prefix(display.visibleLimit)))
                if shown.isEmpty && (display.receiptFilter != .all || reviewFailures.isEmpty) {
                    Text(work.results.isEmpty ? "尚未执行核验。" : "该分组下暂无记录。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                ForEach(shown) { r in
                    HStack(alignment: .top, spacing: 10) {
                        AssetThumbnailView(assetID: r.id)
                        VStack(alignment: .leading, spacing: 3) {
                            HStack {
                                Text(r.label).lineLimit(1)
                                Spacer()
                                Text(formatByteSize(Int64(r.totalBytes)))
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                            if r.syntheticOnly {
                                Text("测试回执，不可清理").font(.caption)
                            } else {
                                let state = LibrarySignal.receipt(r)
                                Button { receiptInfo = r } label: {
                                    HStack(spacing: 4) {
                                        Label(r.fromLocalCache && r.remoteChecked != true ? String(localized: "历史回执") : state.displayTitle, systemImage: state.icon)
                                        Text("查看进度")
                                        Image(systemName: "chevron.right")
                                    }.font(.caption).foregroundStyle(state.tint)
                                }.buttonStyle(.borderless)
                            }
                            if r.fromLocalCache {
                                Text("历史记录 · 清理前需复核本机原件。").font(.caption)
                            } else {
                                if r.ingestStatus == "failed" { Text("请重试并保留本机原件").font(.caption) }
                                else if r.reused { Text("NAS 已有原件，本次未重传").font(.caption) }
                                if !r.cleanupAllowedByAsset { Text("仅支持备份，不可清理").font(.caption) }
                            }
                            Text(r.resourceSummary).font(.caption)
                                .foregroundStyle(r.hasCompleteInventory ? Color.secondary : .orange)
                            Text(ingestLabel(r.ingestStatus)).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .font(.subheadline)
                }
                if filteredReceipts.count > display.visibleLimit {
                    Button("加载更多（剩余 \(filteredReceipts.count - display.visibleLimit) 项）") {
                        display.visibleLimit += 100
                    }
                    .font(.footnote)
                }
                if display.receiptFilter == .all && !reviewFailures.isEmpty {
                    ForEach(Array(reviewFailures.prefix(30))) { failure in
                        HStack(alignment: .top, spacing: 10) {
                            AssetThumbnailView(assetID: failure.id)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(failure.label).font(.subheadline.weight(.medium))
                                Text(failure.reason).font(.caption).foregroundStyle(.red)
                            }
                        }
                    }
                }
            }
        }

    }

    private func ingestLabel(_ status: String) -> String {
        switch status {
        case "pending": "等待图库入库"
        case "disabled": "仅存 NAS，未启用自动入库"
        case "imported": "已入库"
        case "duplicate": "图库已有"
        case "failed": "入库失败，请重试"
        default: "尚无入库回执"
        }
    }
}
