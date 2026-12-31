import SwiftUI

struct TrashView: View {
    @Environment(GalleryStore.self) private var store

    var body: some View {
        Group {
            if let api = store.api {
                NASTrash(api: api).id(api.session.scope)
            } else {
                List {
                    DeviceRecovery()
                    Section("NAS 回收站") {
                        NavigationLink { NASManager() } label: {
                            Label("连接 NAS 查看回收站", systemImage: "externaldrive.badge.plus")
                        }
                    }
                }
            }
        }
        .navigationTitle("回收站")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct DeviceRecovery: View {
    var body: some View {
        Section("本机原件") {
            Label {
                VStack(alignment: .leading, spacing: 4) {
                    Text("系统照片 · 最近删除")
                    Text("请打开系统「照片」App，在「最近删除」中找回本机照片和视频。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            } icon: { Image(systemName: "photo.stack") }
        }
    }
}

private struct NASTrash: View {
    @Environment(GalleryStore.self) private var store
    let api: GalleryAPI
    @State private var page: GalleryPage?
    @State private var rows = [RemotePhoto]()
    @State private var selected = Set<Int>()
    @State private var selecting = false
    @State private var loading = false
    @State private var restoring = false
    @State private var purging = false
    @State private var loadError: String?
    @State private var notice: RemovalResult?
    @State private var purgeNotice: NASPurgeResult?
    @State private var purgeError: String?
    @State private var pending = [RemotePhoto]()
    @State private var checkingPurge = false
    @State private var purgePlan: NASPurgePlan?
    @State private var generation = 0

    private var busy: Bool { loading || restoring || checkingPurge || purging || store.changingPhotos }
    private var writable: Bool { api.session.canManageTrash && !store.offline && api.session.expires > Date() }
    private var destination: String { "\(api.session.displayName) · \(api.session.origin.host ?? "")" }
    private var canPurge: Bool { writable && api.session.isGlobalAdmin }

    var body: some View {
        List {
            if !selecting { DeviceRecovery() }
            if let report = notice {
                Section {
                    Label(report.message, systemImage: report.problems.isEmpty ? "checkmark.circle" : "exclamationmark.circle")
                        .font(.subheadline)
                    Button("知道了") { notice = nil }
                } header: { Text("恢复结果") }
            }
            if let purged = purgeNotice {
                Section {
                    Label(
                        "已清理 \(purged.purgedCount) 项，移入系统废纸篓 \(formatByteSize(purged.freedBytes))",
                        systemImage: purged.errors.isEmpty && (purged.retainedBytes ?? 0) == 0 ? "checkmark.circle" : "exclamationmark.triangle"
                    )
                    .font(.subheadline)
                    if let retained = purged.retainedBytes, retained > 0 {
                        Text("仍有 \(formatByteSize(retained)) 原件作为安全留底保留在磁盘上，未释放这部分空间。")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    if !purged.errors.isEmpty {
                        ForEach(Array(purged.errors.prefix(5).enumerated()), id: \.offset) { _, err in
                            Text(err).font(.caption).foregroundStyle(.orange)
                        }
                        if purged.errors.count > 5 {
                            Text("另有 \(purged.errors.count - 5) 条文件保护提示，未变动文件已安全保留。")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    Button("知道了") { purgeNotice = nil }
                } header: { Text("彻底清理结果") }
            }
            if let purgeError {
                Section {
                    Label(purgeError, systemImage: "exclamationmark.triangle")
                        .font(.subheadline).foregroundStyle(.red)
                    Button("知道了") { self.purgeError = nil }
                } header: { Text("清理提示") }
            }
            Section {
                if !api.session.canManageTrash {
                    Label(RemovalFailure.readOnly.localizedDescription, systemImage: "lock")
                }
                if store.offline {
                    Text(RemovalFailure.offline.localizedDescription)
                }
                if let loadError {
                    Text(loadError).font(.subheadline).foregroundStyle(.secondary)
                    Button("重新加载") { Task { await load() } }.disabled(busy)
                }
                if selecting {
                    Button(selected.count == rows.count ? String(localized: "取消全选") : String(localized: "全选已加载的 \(rows.count) 项")) {
                        selected = selected.count == rows.count ? [] : Set(rows.map(\.id))
                    }.disabled(busy)
                }
                if rows.isEmpty && loadError == nil && !loading && !store.offline {
                    ContentUnavailableView("NAS 回收站为空", systemImage: "trash",
                                           description: Text("移入回收站的 NAS 照片和视频会显示在这里。"))
                }
                ForEach(rows) { item in
                    trashRow(item)
                }
                if loading { ProgressView("正在读取回收站…") }
                if let page, page.remaining > 0 {
                    Button("加载更多 · 剩余 \(page.remaining) 项") { Task { await load(more: true) } }.disabled(busy)
                }
            } header: {
                VStack(alignment: .leading, spacing: 4) {
                    Text("NAS 回收站 · \(page?.ids.count ?? rows.count) 项")
                    Text(destination).textCase(nil)
                }
            } footer: {
                Text("恢复后，原件会重新出现在有权访问该图库的用户的相册中。若原磁盘离线或文件已移走，请先在 NAS 上处理。")
            }
        }
        .toolbar {
            if writable && !rows.isEmpty {
                if !selecting && canPurge {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("清空", role: .destructive) { previewPurge(.all) }
                            .tint(.red)
                            .disabled(busy)
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(selecting ? String(localized: "取消") : String(localized: "选择")) {
                        selected = []
                        selecting.toggle()
                    }.disabled(busy)
                }
            }
        }
        .safeAreaInset(edge: .bottom) {
            if restoring {
                ProgressView("正在恢复到 NAS 图库…").frame(maxWidth: .infinity).padding().background(.bar)
            } else if checkingPurge {
                ProgressView("正在核对回收站清单…").frame(maxWidth: .infinity).padding().background(.bar)
            } else if purging {
                ProgressView("正在核验原件并彻底清理…").frame(maxWidth: .infinity).padding().background(.bar)
            } else if selecting {
                HStack(spacing: 12) {
                    Button("恢复所选 \(selected.count) 项") { pending = rows.filter { selected.contains($0.id) } }
                        .buttonStyle(.borderedProminent)
                        .frame(maxWidth: .infinity)
                        .disabled(selected.isEmpty || !writable || busy)
                    if canPurge {
                        Button("彻底删除", role: .destructive) { previewPurge(.selected(selected.sorted())) }
                            .buttonStyle(.bordered)
                            .tint(.red)
                            .disabled(selected.isEmpty || busy)
                    }
                }
                .padding().background(.bar)
            }
        }
        .navigationBarBackButtonHidden(restoring || purging)
        .alert("恢复 \(pending.count) 项到 NAS 图库？",
               isPresented: Binding(get: { !pending.isEmpty }, set: { if !$0 { pending = [] } }),
               presenting: pending.isEmpty ? nil : pending) { targets in
            Button("取消", role: .cancel) {}
            Button("确认恢复") { restore(targets) }
        } message: { _ in
            Text("将恢复到 \(destination)，不会下载或覆盖本机原件。")
        }
        .alert(purgePlan?.target == .all ? String(localized: "清空 NAS 回收站？") : String(localized: "彻底删除所选项目？"),
               isPresented: Binding(get: { purgePlan != nil }, set: { if !$0 { purgePlan = nil } }),
               presenting: purgePlan) { plan in
            Button("取消", role: .cancel) {}
            Button(plan.target == .all ? String(localized: "确认清空回收站") : String(localized: "确认彻底删除"), role: .destructive) { purge(plan) }
        } message: { plan in
            Text("\(destination) 已核对 \(plan.count) 项，共 \(formatByteSize(plan.bytes))。原件将移入 NAS 系统废纸篓或回收目录，无法在相册内撤销。清单变化后需重新核对。")
        }
        .task(id: api.session) {
            purgePlan = nil
            rows = []; page = nil; notice = nil; purgeNotice = nil; purgeError = nil; pending = []; selected = []; selecting = false
            await load()
        }
        .refreshable {
            if !busy { await load() }
        }
        .onChange(of: store.changeGeneration) { _, _ in
            if !restoring && !purging && !checkingPurge && purgePlan == nil { Task { await load() } }
        }
    }

    private func trashRow(_ item: RemotePhoto) -> some View {
        HStack(spacing: 12) {
            GalleryImage(item: GalleryItem(local: nil, remote: item), cover: true)
                .frame(width: 54, height: 54).clipShape(.rect(cornerRadius: 8)).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 5) {
                Text(item.filename).lineLimit(2).truncationMode(.middle)
                HStack(spacing: 6) {
                    if let timestamp = item.deletedAt {
                        Text("移入于 \(displayDate(timestamp))")
                    }
                    if item.fileSize > 0 {
                        Text("· " + formatByteSize(item.fileSize))
                    }
                }
                .font(.caption).foregroundStyle(.secondary)
                if item.isMissing == true {
                    Label("原文件不可用", systemImage: "exclamationmark.triangle").font(.caption).foregroundStyle(.orange)
                }
            }
            Spacer(minLength: 0)
            if selecting {
                Button {
                    if !selected.insert(item.id).inserted { selected.remove(item.id) }
                } label: {
                    Image(systemName: selected.contains(item.id) ? "checkmark.circle.fill" : "circle")
                        .font(.title2).frame(width: 44, height: 44)
                }
                .accessibilityLabel(selected.contains(item.id) ? String(localized: "取消选择 \(item.filename)") : String(localized: "选择 \(item.filename)"))
                .accessibilityAddTraits(selected.contains(item.id) ? .isSelected : [])
                .disabled(busy)
            } else if writable {
                Button("恢复") { pending = [item] }
                    .buttonStyle(.bordered).fixedSize().disabled(busy)
                    .accessibilityLabel("恢复 \(item.filename)")
            }
        }
    }

    private func displayDate(_ stamp: String) -> String {
        let date = (try? Date(stamp, strategy: .iso8601.time(includingFractionalSeconds: true)))
            ?? (try? Date(stamp, strategy: .iso8601))
        return date?.formatted(date: .abbreviated, time: .shortened) ?? stamp
    }

    private func load(more: Bool = false) async {
        generation += 1
        let version = generation, session = api.session
        loading = true; loadError = nil
        defer { if version == generation { loading = false } }
        do {
            if store.offline { await store.refreshRemote() }
            guard session == store.api?.session, version == generation else { return }
            guard !store.offline else { throw RemovalFailure.offline }
            var next: GalleryPage
            if more, let page { next = page }
            else { next = try await api.selection(["trashed": "1"]) }
            try Task.checkCancellation()
            guard session == store.api?.session, version == generation else { return }
            let requested = Set(next.next)
            let batch = try await api.items(next)
            try Task.checkCancellation()
            guard session == store.api?.session, version == generation else { return }
            var seen = more ? Set(rows.map(\.id)) : Set<Int>()
            guard batch.allSatisfy({ requested.contains($0.id) && $0.deletedAt?.isEmpty == false && seen.insert($0.id).inserted })
            else { throw RemovalFailure.changed }
            next.cursor += next.next.count
            page = next
            if more { rows += batch }
            else { rows = batch; selected = []; selecting = false; pending = [] }
        } catch {
            guard !Task.isCancelled, version == generation, session == store.api?.session else { return }
            loadError = error.localizedDescription
            await store.handle(error, scope: session.scope)
        }
    }

    private func restore(_ targets: [RemotePhoto]) {
        guard !busy, writable, !targets.isEmpty else { return }
        restoring = true
        let session = api.session
        Task {
            defer { restoring = false }
            let result = await store.restorePhotos(targets, session: session)
            guard store.api?.session == session else { return }
            notice = result
            rows.removeAll { result.restored.contains($0.id) }
            selected = []; selecting = false
            await load()
        }
    }

    private func previewPurge(_ target: NASPurgeTarget) {
        guard !busy, canPurge else { return }
        checkingPurge = true
        purgeNotice = nil
        purgeError = nil
        let session = api.session
        Task {
            defer { checkingPurge = false }
            do {
                let plan = try await api.previewPurge(target)
                guard store.api?.session == session, canPurge else { return }
                purgePlan = plan
            } catch {
                guard store.api?.session == session else { return }
                purgeError = error.localizedDescription
                await store.handle(error, scope: session.scope)
                if store.api?.session == session { await load() }
            }
        }
    }

    private func purge(_ plan: NASPurgePlan) {
        guard !busy, canPurge, store.api?.session == api.session else { return }
        purging = true
        purgeNotice = nil
        purgeError = nil
        let session = api.session
        Task {
            defer { purging = false }
            do {
                let result = try await api.purgeTrash(plan)
                guard store.api?.session == session else { return }
                purgeNotice = result
                selected = []; selecting = false
                await store.refreshRemote()
                await load()
            } catch {
                guard store.api?.session == session else { return }
                purgeError = error.localizedDescription
                await store.handle(error, scope: session.scope)
                if store.api?.session == session { await load() }
            }
        }
    }
}
