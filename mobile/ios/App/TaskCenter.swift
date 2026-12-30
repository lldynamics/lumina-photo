import SwiftUI

private struct PendingWork {
    let failures: Int
    let conflicts: Int
    let missing: Int
    let downloads: Int
    let expiring: [GallerySession]
    let family: Int

    @MainActor init(_ store: GalleryStore, _ work: UploadModel, now: Date) {
        var failed = store.alerts.ingest
        failed.formUnion(work.failures.map(\.id))
        failed.formUnion(work.failedReceiptIDs)
        failures = failed.count
        conflicts = store.sync.enabled ? store.sync.conflicts.count : 0
        missing = store.alerts.missing.count
        downloads = store.downloads.jobs.lazy.filter { $0.phase == .failed }.count
        expiring = store.profiles.sessions.filter { $0.expires.timeIntervalSince(now) <= 86400 && $0.expires > now }
        family = store.familyNews.count
    }

    var needsAction: Bool { failures + conflicts + missing + downloads > 0 || !expiring.isEmpty }
    var hasNews: Bool { needsAction || family > 0 }
}

struct TaskCenterButton: View {
    @Environment(GalleryStore.self) private var store
    @EnvironmentObject private var work: UploadModel
    @Binding var presented: Bool

    var body: some View {
        let news = !store.favorites.changes.pending.isEmpty || store.favorites.issue != nil || !store.alerts.ingest.isEmpty || !store.alerts.missing.isEmpty ||
            !work.failures.isEmpty || !work.failedReceiptIDs.isEmpty ||
            (store.sync.enabled && !store.sync.conflicts.isEmpty) || !store.familyNews.isEmpty ||
            store.downloads.jobs.contains { $0.phase == .failed } ||
            store.profiles.sessions.contains { $0.expires > store.retentionDate && $0.expires.timeIntervalSince(store.retentionDate) <= 86400 }
        Menu {
            Button("照片备份", systemImage: "icloud.and.arrow.up") { store.backupPage = .home }
                .accessibilityIdentifier("gallery.backup")
            Button("待处理中心", systemImage: "tray.full") { presented = true }
                .keyboardShortcut("j", modifiers: [.command, .shift])
        } label: {
            BackupRing(size: 28, idleSymbol: "icloud.and.arrow.up")
                .overlay(alignment: .topTrailing) {
                    if news { Circle().fill(.red).frame(width: 9, height: 9) }
                }
                .frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .accessibilityIdentifier("gallery.tasks")
        .accessibilityLabel("备份与待处理")
        .accessibilityValue([work.running ? "备份中" : "", news ? "有新动态" : "暂无提醒"]
            .filter { !$0.isEmpty }.joined(separator: "，"))
    }
}

struct TaskCenter: View {
    @Environment(GalleryStore.self) private var store
    @EnvironmentObject private var work: UploadModel
    @State private var transfer: TransferTab?
    @State private var discardMarks = false
    @State private var followUpIDs = Set<String>()

    var body: some View {
        let pending = PendingWork(store, work, now: store.retentionDate)
        List {
            if !store.favorites.changes.pending.isEmpty || store.favorites.issue != nil {
                Section(store.favorites.changes.pending.isEmpty ? "NAS 收藏提醒" : "NAS 收藏 · 待同步 \(store.favorites.changes.pending.count) 项") {
                    if let issue = store.favorites.issue { Text(issue).foregroundStyle(.secondary) }
                    if store.favorites.changes.pending.isEmpty && !store.favorites.unreadable {
                        Button("清除提醒") { store.favorites.clearIssue() }
                            .disabled(store.favorites.sending)
                    } else {
                        Button("重新连接并同步收藏") {
                            Task {
                                if store.offline { await store.refreshRemote() }
                                await store.favorites.flush(store)
                            }
                        }.disabled(store.favorites.sending)
                        Button("放弃未同步的收藏更改", role: .destructive) { discardMarks = true }
                            .disabled(store.favorites.sending)
                            .confirmationDialog("放弃本账号待同步的收藏更改？已同步的收藏和原件不受影响。",
                                                isPresented: $discardMarks, titleVisibility: .visible) {
                                Button("确认放弃", role: .destructive) { store.favorites.discard() }
                            }
                    }
                }
            } else if !pending.hasNews {
                ContentUnavailableView("暂无待处理事项", systemImage: "checkmark.circle",
                    description: Text("查看任务与回执可进一步核对备份进度。"))
                    .listRowBackground(Color.clear)
            }
            if pending.needsAction {
                Section("需要处理") {
                    if pending.failures > 0 {
                        Button {
                            followUpIDs = store.alerts.ingest.union(work.failedReceiptIDs)
                            transfer = .queue
                        } label: {
                            row("上传或入库失败", symbol: "exclamationmark.icloud", count: pending.failures)
                        }
                    }
                    if pending.conflicts > 0 {
                        NavigationLink { SyncSettings() } label: {
                            row("跨设备同步冲突", symbol: "arrow.triangle.2.circlepath", count: pending.conflicts)
                        }
                    }
                    if pending.missing > 0 {
                        NavigationLink { MissingOriginals() } label: {
                            row("NAS 原件缺失", symbol: "externaldrive.badge.exclamationmark", count: pending.missing)
                        }
                    }
                    if pending.downloads > 0 {
                        NavigationLink { OfflinePage() } label: {
                            row("下载失败", symbol: "arrow.down.circle", count: pending.downloads)
                        }
                    }
                    ForEach(pending.expiring, id: \.scope) { session in
                        VStack(alignment: .leading, spacing: 6) {
                            Text(session.displayName + " · " + ConnectionSummary.destination(session.origin.absoluteString))
                                .font(.headline)
                            ExpiryNotice(session: session)
                        }
                    }
                }
            }
            if pending.family > 0 {
                Section("家庭动态") {
                    NavigationLink { FamilyPage() } label: {
                        row("有更新的家庭相册", symbol: "person.2", count: pending.family)
                    }
                }
            }
            Section {
                Button("备份任务与回执", systemImage: "tray.full") {
                    followUpIDs.removeAll()
                    transfer = .queue
                }
                NavigationLink("NAS 管理与诊断") { NASManager() }
            } footer: {
                Text("按当前设备的任务、已加载的图库和回执统计。登录到期提醒包含所有已登录账号。")
            }
        }
        .refreshable {
            await store.refreshRemote()
            await store.refreshFamilyNews()
        }
        .navigationTitle("待处理中心").navigationBarTitleDisplayMode(.inline)
        .galleryOLEDBackground()
        .sheet(item: $transfer) { TransferView(startAt: $0, followUpIDs: followUpIDs) }
    }

    private func row(_ name: String, symbol: String, count: Int) -> some View {
        HStack {
            Label(name, systemImage: symbol)
            Spacer()
            Text("\(count)").monospacedDigit().foregroundStyle(.secondary)
        }.accessibilityElement(children: .combine)
    }
}

private struct MissingOriginals: View {
    @Environment(GalleryStore.self) private var store
    @State private var photo: GalleryItem?
    var body: some View {
        List {
            Section {
                Button("刷新图库", systemImage: "arrow.clockwise") { Task { await store.refreshRemote() } }
                    .disabled(store.loadingRemote || store.api == nil)
                NavigationLink("检查 NAS 连接") { NASManager() }
                if let message = store.message { Text(message).foregroundStyle(.secondary) }
            } footer: { Text("请保留现有副本。这里仅显示当前已加载且报告原件缺失的 NAS 项目。") }
            if store.alerts.missing.isEmpty {
                Text("当前列表中没有缺失项目").foregroundStyle(.secondary)
            }
            ForEach(store.alerts.missing) { item in
                Button { photo = GalleryItem(local: nil, remote: item) } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(item.filename)
                        Text(item.date.formatted()).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }.navigationTitle("NAS 原件缺失")
            .galleryOLEDBackground()
            .sheet(item: $photo) { StatusSheet(item: $0) }
    }
}
