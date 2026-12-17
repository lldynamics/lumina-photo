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
    @State private var loadError: String?
    @State private var notice: RemovalResult?
    @State private var pending = [RemotePhoto]()
    @State private var generation = 0

    private var busy: Bool { loading || restoring || store.changingPhotos }
    private var writable: Bool { api.session.canManageTrash && !store.offline && api.session.expires > Date() }
    private var destination: String { "\(api.session.displayName) · \(api.session.origin.host ?? "")" }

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
                    Button(selected.count == rows.count ? "取消全选" : "全选已加载的 \(rows.count) 项") {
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
                ToolbarItem(placement: .topBarTrailing) {
                    Button(selecting ? "取消" : "选择") {
                        selected = []
                        selecting.toggle()
                    }.disabled(busy)
                }
            }
        }
        .safeAreaInset(edge: .bottom) {
            if restoring {
                ProgressView("正在恢复到 NAS 图库…").frame(maxWidth: .infinity).padding().background(.bar)
            } else if selecting {
                Button("恢复所选 \(selected.count) 项") { pending = rows.filter { selected.contains($0.id) } }
                    .buttonStyle(.borderedProminent).disabled(selected.isEmpty || !writable || busy)
                    .frame(maxWidth: .infinity).padding().background(.bar)
            }
        }
        .navigationBarBackButtonHidden(restoring)
        .alert("恢复 \(pending.count) 项到 NAS 图库？",
               isPresented: Binding(get: { !pending.isEmpty }, set: { if !$0 { pending = [] } }),
               presenting: pending.isEmpty ? nil : pending) { targets in
            Button("取消", role: .cancel) {}
            Button("确认恢复") { restore(targets) }
        } message: { _ in
            Text("将恢复到 \(destination)，不会下载或覆盖本机原件。")
        }
        .task(id: api.session) {
            rows = []; page = nil; notice = nil; pending = []; selected = []; selecting = false
            await load()
        }
        .refreshable {
            if !busy { await load() }
        }
        .onChange(of: store.changeGeneration) { _, _ in
            if !restoring { Task { await load() } }
        }
    }

    private func trashRow(_ item: RemotePhoto) -> some View {
        HStack(spacing: 12) {
            GalleryImage(item: GalleryItem(local: nil, remote: item), cover: true)
                .frame(width: 54, height: 54).clipShape(.rect(cornerRadius: 8)).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 5) {
                Text(item.filename).lineLimit(2).truncationMode(.middle)
                if let timestamp = item.deletedAt {
                    Text("移入于 " + displayDate(timestamp)).font(.caption).foregroundStyle(.secondary)
                }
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
                .accessibilityLabel((selected.contains(item.id) ? "取消选择 " : "选择 ") + item.filename)
                .accessibilityAddTraits(selected.contains(item.id) ? .isSelected : [])
                .disabled(busy)
            } else if writable {
                Button("恢复") { pending = [item] }
                    .buttonStyle(.bordered).fixedSize().disabled(busy)
                    .accessibilityLabel("恢复 " + item.filename)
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
}
