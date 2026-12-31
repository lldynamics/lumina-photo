import SwiftUI

struct TransferTaskList: View {
    @ObservedObject var work: UploadModel
    @ObservedObject var manager: TransferAutomation
    @Binding var queueFilter: QueueFilter
    @Binding var queueLimit: Int
    @Binding var refreshing: Task<Void, Never>?
    let followUpIDs: Set<String>
    let busy: Bool
    let gallery: URL?
    let useClient: ((NASClient) -> Void) -> Void
    let pauseBackup: () -> Void
    @State private var recovery: RecoveryReview?

    private struct RecoveryReview: Identifiable {
        let id: UUID
        let issue: QueueStorageError
    }

    var body: some View {
        List {
            Section("上传进度") {
                summary
                if let issue = work.restoreIssue, !work.running {
                    Button("重试读取任务") { work.restore(endpoint: work.queueEndpoint) }.disabled(busy)
                    if issue.canIsolate {
                        Button(issue == .invalidQueue ? String(localized: "隔离异常任务…") : String(localized: "隔离本机上传数据库…"), role: .destructive) {
                            recovery = RecoveryReview(id: work.queueGeneration, issue: issue)
                        }
                        .disabled(busy)
                    }
                }
                if work.running && work.activeTask != nil {
                    Button("暂停全部，保留断点") { pauseBackup() }
                }
                if work.paused && !work.running {
                    Button("继续等待中的任务") { useClient { work.resume(client: $0) } }.disabled(busy)
                }
                if !work.failures.isEmpty {
                    Button("仅重试失败的 \(work.failures.count) 项") { useClient { work.retryFailed(client: $0) } }.disabled(busy)
                }
                if !followUpIDs.isEmpty {
                    Button("单独复核这 \(followUpIDs.count) 项的入库和备份回执") {
                        useClient { client in
                            Task { await work.reviewReceipts(followUpIDs, client: client) }
                        }
                    }.disabled(busy || work.checkingStatus)
                }
                if work.hasMoreHistory {
                    Button(work.historyCursor == nil ? "读取此目标的历史回执" : "读取更多历史回执") {
                        useClient { client in Task { await work.loadSavedReceipts(client: client) } }
                    }.disabled(busy || work.checkingStatus)
                }
                if !work.results.isEmpty {
                    if let refreshing {
                        Button("停止刷新回执") { refreshing.cancel() }
                    } else {
                        Button("刷新入库和独立备份回执") {
                            useClient { client in
                                refreshing = Task {
                                    defer { refreshing = nil }
                                    await work.refreshReceipts(client: client)
                                }
                            }
                        }.disabled(busy)
                    }
                }
                if let gallery { Link("前往网页相册", destination: gallery) }
            }
            if !work.queue.isEmpty {
                let total = work.queue.count(queueFilter)
                let shown = work.queue.page(queueFilter, limit: queueLimit)
                Section("\(queueFilter.displayTitle) \(total) 项 · 队列共 \(work.queue.count) 项") {
                    Picker("队列筛选", selection: Binding(get: { queueFilter }, set: { filter in
                        queueLimit = 60
                        queueFilter = filter
                    })) {
                        ForEach(QueueFilter.allCases) { option in
                            Text(option.displayTitle).tag(option)
                        }
                    }
                    .pickerStyle(.menu)
                    .accessibilityIdentifier("backup.queueFilter")
                    if shown.isEmpty {
                        Text("当前筛选下暂无队列项目。")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(shown) { item in
                            HStack {
                                AssetThumbnailView(assetID: item.id)
                                VStack(alignment: .leading) {
                                    Text(item.label).lineLimit(1)
                                    Label(LibrarySignal.queue(item.state).displayTitle, systemImage: LibrarySignal.queue(item.state).icon)
                                        .font(.caption).foregroundStyle(LibrarySignal.queue(item.state).tint)
                                    if let reason = item.reason { Text(reason).font(.caption).foregroundStyle(.secondary) }
                                }
                                Spacer()
                                Menu {
                                    if item.state == .failed {
                                        Button("重试") { useClient { work.retryOne(item.id, client: $0) } }.disabled(busy)
                                    } else {
                                        Button(item.state == .paused ? "放回等待队列" : "暂停该项") { work.togglePause(item.id) }
                                            .disabled(!work.canTogglePause(item))
                                        if item.state == .waiting { Button("优先上传") { work.prioritize(item.id) } }
                                    }
                                    if item.state != .active { Button("移出队列，保留原件", role: .destructive) { work.discard(item.id) } }
                                } label: { Image(systemName: "ellipsis.circle").frame(width: 44, height: 44) }
                                .accessibilityLabel("管理 \(item.label)")
                            }
                        }
                        if total > shown.count {
                            Button("显示更多") { queueLimit += 60 }
                                .accessibilityIdentifier("backup.queueMore")
                        }
                    }
                }
            }
            if !work.results.isEmpty || !work.failures.isEmpty {
                Section {
                    NavigationLink("回执与核验", value: TransferTab.receipts)
                }
            }
            if !work.history.isEmpty { RecentTransferHistory(work: work) }
            if work.queue.isEmpty && work.results.isEmpty && work.failures.isEmpty && work.history.isEmpty && !work.running {
                Section {
                    VStack(spacing: 12) {
                        Image(systemName: "checkmark.circle")
                            .font(.system(size: 40, weight: .light))
                            .foregroundStyle(.secondary)
                        Text("暂无备份任务")
                            .font(.headline)
                        Text("前往「上传」选择照片，或开启自动增量备份。")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                        NavigationLink(value: TransferTab.upload) {
                            HStack(spacing: 6) {
                                Image(systemName: "photo.stack")
                                Text("选择上传范围")
                            }
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 20)
                            .padding(.vertical, 10)
                            .background(GalleryPalette.actionFill, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .padding(.top, 4)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 32)
                    .listRowBackground(Color.clear)
                }
            }
        }
        .galleryOLEDBackground()
        .alert(
            recovery?.issue == .corruptDatabase ? String(localized: "隔离所有目标的本机上传记录？")
                : String(localized: "隔离当前目标的异常任务？"),
            isPresented: Binding(get: { recovery != nil }, set: { if !$0 { recovery = nil } }),
            presenting: recovery
        ) { review in
            Button("确认隔离", role: .destructive) {
                work.isolateQueueDamage(review.issue, generation: review.id)
            }
            Button("取消", role: .cancel) {}
        } message: { review in
            if review.issue == .corruptDatabase {
                Text("请先重试。确认后将保留损坏的数据库文件，重新建立空库。所有目标的任务、历史和回执都需要重新核对。手机和 NAS 原件不会删除。")
            } else {
                Text("只隔离仍无法读取的任务，保留正常任务、其它目标和历史记录。隔离的任务需要重新选择。")
            }
        }
    }

    @ViewBuilder private var summary: some View {
        if work.progressTotal > 0 {
            ProgressView(value: Double(work.progressDone), total: Double(work.progressTotal)) {
                HStack {
                    Text("\(work.progressDone) / \(work.progressTotal)").monospacedDigit()
                    Spacer()
                    if work.running && work.bytesPerSecond > 0 {
                        Text("\(formatByteSize(Int64(work.bytesPerSecond)))/s")
                    }
                }
            }
        }
        if let cloud = work.iCloudDownloadProgress { ProgressView("正在读取 iCloud 原件", value: cloud) }
        if let estimate = manager.estimate() { Text(estimate).font(.caption).foregroundStyle(.secondary) }
        LabeledContent("已传输", value: formatByteSize(work.uploadedBytes))
        LabeledContent("待处理", value: "\(work.queue.count) 项")
        LabeledContent("新传 / 已有 / 失败", value: "\(work.uploadedItemCount) / \(work.skippedRemoteCount + work.skippedCacheCount) / \(work.failures.count)")
        if !work.message.isEmpty { Text(work.message).font(.footnote).foregroundStyle(.secondary) }
    }
}

struct RecentTransferHistory: View {
    @ObservedObject var work: UploadModel

    var body: some View {
        Section("最近任务") {
            ForEach(work.history.prefix(20)) { log in
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(log.date.formatted(date: .abbreviated, time: .shortened))
                        Spacer()
                        Text(log.completed ? "已结束" : "未完成").font(.caption)
                    }
                    Text("新传 \(log.uploaded) · 跳过 \(log.skipped) · 失败 \(log.failed) · \(formatByteSize(log.bytes))")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
        }
    }
}
