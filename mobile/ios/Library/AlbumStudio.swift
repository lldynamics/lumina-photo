import Photos
import SwiftUI

struct AlbumStudio: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    var items: [GalleryItem] = []
    var original: AlbumLink?
    var destination: AlbumLink?
    @State private var nas = false
    @State private var name = ""
    @State private var target = ""
    @State private var merging = false
    @State private var inspected: String?
    @State private var duplicates = 0
    @State private var owner: UUID?
    @State private var access: UUID?
    @State private var previewError: String?
    @State private var retry = 0
    private var previewTarget: AlbumLink? {
        guard !items.isEmpty && !target.isEmpty else { return nil }
        return choices.first { $0.id == target }
    }
    private var inspectionID: String { "\(target).\(retry).\(store.localGeneration).\(store.changeGeneration)" }
    @State private var busy = false
    @State private var issue: String?
    private var choices: [AlbumLink] {
        (nas ? store.albums : store.localAlbums.filter(\.editable)).filter { $0.id != original?.id }
    }
    private var title: String {
        if original != nil { return merging ? "合并相册" : "重命名" }
        return items.isEmpty ? "新建相册" : "加入相册"
    }
    private var valid: Bool {
        if !items.isEmpty && !items.allSatisfy({ nas ? $0.remote != nil : $0.local != nil }) { return false }
        if nas && (store.api?.session.isReadOnly != false || store.api?.session.isLocked != false || store.offline) { return false }
        if !nas && !store.canRead { return false }
        if let previewTarget {
            guard !previewTarget.locked, inspected == inspectionID, duplicates < items.count else { return false }
        }
        if merging || !target.isEmpty { return choices.contains { $0.id == target } }
        return !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    var body: some View {
        NavigationStack {
            Form {
                Section {
                    if original == nil && destination == nil {
                        Picker("位置", selection: $nas) {
                            Text("系统相册").tag(false)
                            if store.api?.session.isReadOnly == false { Text("NAS").tag(true) }
                        }.pickerStyle(.segmented).onChange(of: nas) { _, _ in target = "" }
                    }
                    if let original {
                        Text(original.title)
                        Toggle("合并到其他相册，保留原相册", isOn: $merging)
                            .onChange(of: merging) { _, _ in target = "" }
                    }
                    if !items.isEmpty || merging {
                        Picker("目标相册", selection: $target) {
                            Text(merging ? "选择相册" : "新建相册").tag("")
                            ForEach(choices) { link in Text(link.title).tag(link.id) }
                        }
                    }
                    if !merging && target.isEmpty { TextField("相册名称", text: $name) }
                } footer: {
                    if !items.isEmpty {
                        Text("已选 \(items.count) 项。仅能加入所有所选照片都已存在的图库，不会上传或下载原件。")
                    } else if merging {
                        Text("将可访问的照片加入目标相册，不移动或删除原片。")
                    }
                }
                if let issue { Text(issue).foregroundStyle(.red) }
                if let previewTarget {
                    if let previewError {
                        Text(previewError).foregroundStyle(.red)
                        Button("重新核对目标相册") { retry += 1 }
                    } else {
                        DropPreview(items: items, target: previewTarget, duplicates: inspected == inspectionID ? duplicates : nil)
                    }
                }
                if busy { ProgressView("正在更新相册…") }
            }
            .disabled(busy)
            .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
            .task(id: inspectionID) { await inspect() }
            .onChange(of: store.visibleScope) { _, _ in dismiss() }
            .onChange(of: store.api?.unlockEpoch) { dismiss() }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await save() } }.disabled(!valid || busy)
                }
            }.interactiveDismissDisabled(busy)
            .onAppear {
                owner = store.visibleScope
                access = store.api?.unlockEpoch
                name = original?.title ?? ""
                nas =
                    (original ?? destination)?.filter["albumId"] != nil
                    || (destination == nil && original == nil && items.contains { $0.local == nil })
                target = destination?.id ?? ""
            }
        }
    }
    private func inspect() async {
        inspected = nil
        previewError = nil
        let key = inspectionID
        guard let link = previewTarget else { return }
        do {
            let count: Int
            if let id = link.localID {
                let ids = Set(items.compactMap { $0.local?.id })
                count = try await Task.detached(priority: .userInitiated) {
                    guard let album = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [id], options: nil).firstObject,
                          album.canPerform(.addContent) else { throw TransferError.permission }
                    let assets = PHAsset.fetchAssets(in: album, options: nil)
                    var found = 0
                    for index in 0..<assets.count {
                        if ids.contains(assets.object(at: index).localIdentifier) { found += 1 }
                        if found == ids.count { break }
                    }
                    return found
                }.value
            } else {
                guard let api = store.api, !store.offline, link.filter["albumId"] != nil else { throw TransferError.unavailable }
                let page = try await api.selection(link.filter.merging(["includeSubAlbums": "0"]) { _, value in value })
                guard api.matchesAccess(store.api) else { return }
                let ids = Set(items.compactMap { $0.remote?.id })
                count = ids.intersection(page.ids).count
            }
            guard !Task.isCancelled, key == inspectionID else { return }
            duplicates = count
            inspected = key
        } catch {
            guard !Task.isCancelled, key == inspectionID else { return }
            previewError = error.localizedDescription
        }
    }

    private func save() async {
        guard valid, !busy, store.visibleScope == owner, access == store.api?.unlockEpoch else { return }
        busy = true
        defer { busy = false }
        let api = store.api
        let destination = choices.first { $0.id == target }
        let clean = name.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            if nas, let api {
                var pages: [String]?
                if !items.isEmpty {
                    pages = try await api.checkMetadataTargets(items.compactMap(\.remote))
                    guard api.matchesAccess(store.api), valid else { throw GalleryError.mismatch }
                }
                var ids = items.compactMap { $0.remote?.id }
                if let id = original?.filter["albumId"], !merging {
                    guard let number = Int(id), number > 0, String(number) == id else { throw GalleryError.invalid }
                    _ = try await api.mutate("albums/" + id, ["name": clean], method: "PATCH")
                } else {
                    if merging, let original {
                        ids = try await api.selection(original.filter.merging(["includeSubAlbums": "0"]) { _, b in b }).ids
                        guard api.matchesAccess(store.api), valid else { throw GalleryError.expired }
                    }
                    if let destination {
                        guard let id = destination.filter["albumId"] else { throw GalleryError.mismatch }
                        if !ids.isEmpty {
                            try await api.batchAlbum(id, mediaIds: ids, removing: false, expectedEditPages: pages)
                        }
                    } else if ids.isEmpty {
                        _ = try await api.mutate("albums", ["name": clean])
                    } else {
                        struct Create: Encodable {
                            let name: String
                            let mediaIds: [Int]
                            let expectedEditPages: [String]?
                            let requireAll = true
                        }
                        struct Created: Decodable { let id: Int; let addedCount: Int }
                        let payload = Create(name: clean, mediaIds: ids, expectedEditPages: pages)
                        let data = try await api.mutate("albums", payload)
                        let result = try JSONDecoder().decode(Created.self, from: data)
                        guard result.id > 0, result.addedCount == ids.count else { throw GalleryError.mismatch }
                    }
                }
                guard api.matchesAccess(store.api) else { return }
                await store.refreshRemote()
                guard api.matchesAccess(store.api) else { return }
            } else {
                let old = original?.localID.flatMap {
                    PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [$0], options: nil).firstObject
                }
                let dest = destination?.localID.flatMap {
                    PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [$0], options: nil).firstObject
                }
                if (original != nil && old == nil) || (destination != nil && dest == nil) { throw TransferError.permission }
                let ids = items.compactMap { $0.local?.id }
                let assets =
                    merging && old != nil
                    ? PHAsset.fetchAssets(in: old!, options: nil)
                    : PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil)
                guard merging || assets.count == items.count else { throw TransferError.permission }
                let rename = old != nil && !merging
                guard (rename ? old?.canPerform(.rename) : dest?.canPerform(.addContent)) != false else {
                    throw TransferError.permission
                }
                try await PHPhotoLibrary.shared().performChanges {
                    if rename, let old {
                        PHAssetCollectionChangeRequest(for: old)?.title = clean
                    } else if let dest {
                        PHAssetCollectionChangeRequest(for: dest)?.addAssets(assets)
                    } else {
                        let change = PHAssetCollectionChangeRequest.creationRequestForAssetCollection(withTitle: clean)
                        if assets.count > 0 { change.addAssets(assets) }
                    }
                }
                store.scheduleRefresh(work: TransferAutomation.shared.work)
            }
            dismiss()
        } catch {
            if let api { await store.handle(error, scope: api.session.scope) }
            issue = error.localizedDescription + (nas ? " 请刷新后确认已完成的部分。" : "")
        }
    }
}

struct OrganizeBrowser: View {
    private struct Query: Equatable {
        let retry: Int
        let session: GallerySession?
        let unlockEpoch: UUID?
    }

    enum Kind: String, CaseIterable, Identifiable {
        case duplicates = "重复照片"
        case similar = "相似照片"
        case large = "大文件"
        case shared = "公开外链"
        var id: String { rawValue }
        var icon: String {
            switch self {
            case .duplicates: "square.on.square"
            case .similar: "rectangle.on.rectangle.angled"
            case .large: "externaldrive"
            case .shared: "link"
            }
        }
    }
    struct Shares: Decodable {
        struct Row: Decodable, Identifiable {
            let id: Int
            let title: String
            let albumId: Int?
            let itemCount: Int
            let expiresAt: String?
        }
        let shares: [Row]
    }
    struct Groups: Decodable {
        struct Group: Decodable {
            struct ID: Decodable { let id: Int }
            let items: [ID]
        }
        let groups: [Group]
    }
    let kind: Kind
    @Environment(GalleryStore.self) private var store
    @State private var links = [AlbumLink]()
    @State private var shares = [Shares.Row]()
    @State private var loading = true
    @State private var issue: String?
    @State private var retry = 0
    var body: some View {
        Group {
            if kind == .shared {
                SharesManagerView()
            } else {
                List {
                    if loading {
                        ProgressView()
                    } else if let issue {
                        Text(issue)
                        Button("重新加载") { retry += 1 }
                    } else if links.isEmpty && shares.isEmpty {
                        ContentUnavailableView("暂无结果", systemImage: kind.icon)
                    }
                    if !links.isEmpty {
                        Section {
                            ForEach(links) { link in
                                NavigationLink {
                                    AlbumPhotos(link: link)
                                } label: {
                                    LabeledContent(link.title, value: "\(link.count) 项")
                                }
                            }
                        } footer: {
                            Text("来自 NAS。分组仅用于查看和对比，不会自动删除照片。")
                        }
                    }
                }
                .navigationTitle(kind.rawValue)
                .task(id: Query(retry: retry, session: store.api?.session, unlockEpoch: store.api?.unlockEpoch)) {
                    links = []
                    shares = []
                    guard let api = store.api, !api.session.isLocked else { loading = false; return }
                    loading = true
                    issue = nil
                    defer { if !Task.isCancelled && api.matchesAccess(store.api) { loading = false } }
                    do {
                        switch kind {
                        case .shared: break
                        case .large:
                            let filter = ["minFileSizeBytes": "104857600"]
                            let page = try await api.selection(filter)
                            guard !Task.isCancelled, api.matchesAccess(store.api) else { return }
                            links = [
                                AlbumLink(
                                    id: "large", title: "100 MB 及以上", count: page.ids.count, symbol: kind.icon, filter: filter,
                                    ids: page.ids)
                            ]
                        case .similar, .duplicates:
                            let result: Groups = try await api.get(
                                "timeline/" + (kind == .similar ? "similar" : "duplicates"), ["limit": "200"])
                            guard !Task.isCancelled, api.matchesAccess(store.api) else { return }
                            links = result.groups.enumerated().map { i, group in
                                AlbumLink(
                                    id: "group-\(i)", title: kind.rawValue + " \(i+1)", count: group.items.count,
                                    symbol: kind.icon, ids: group.items.map(\.id))
                            }
                        }
                    } catch {
                        guard !Task.isCancelled, api.matchesAccess(store.api) else { return }
                        issue = error.localizedDescription
                        await store.handle(error, scope: api.session.scope)
                    }
                }
            }
        }
    }
}

struct CoverPicker: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let item: GalleryItem
    let completed: (String) -> Void
    @State private var working = false
    @State private var issue: String?
    @State private var albums: [AlbumLink] = []
    var body: some View {
        NavigationStack {
            List {
                if let issue { Text(issue).foregroundStyle(.red) }
                if working { ProgressView() }
                Section("本机相册") {
                    ForEach(albums) { link in Button(link.title) { set(link) } }
                }
                if let remote = item.remote, let api = store.api, !store.offline {
                    Section("NAS 相册 · 仅限包含这张照片的相册") {
                        ForEach(store.albums) { link in
                            Button(link.title) {
                                working = true
                                issue = nil
                                Task {
                                    defer { working = false }
                                    do {
                                        let selection = try await api.selection(link.filter)
                                        guard selection.ids.contains(remote.id), api.matchesAccess(store.api) else {
                                            issue = "请先将照片加入此相册。"; return
                                        }
                                        set(link)
                                    } catch {
                                        issue = error.localizedDescription
                                        await store.handle(error, scope: api.session.scope)
                                    }
                                }
                            }
                        }
                    }
                }
                if !working && albums.isEmpty && (item.remote == nil || store.albums.isEmpty || store.offline) {
                    Text("没有可设置的相册，请先将照片加入相册。")
                }
            }.disabled(working)
                .navigationTitle("设为相册封面").navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("取消") { dismiss() } }
                .task {
                    guard let local = item.local else { return }
                    working = true
                    let ids = await Task.detached {
                        var result = Set<String>()
                        if let asset = PHAsset.fetchAssets(withLocalIdentifiers: [local.id], options: nil).firstObject {
                            let matches = PHAssetCollection.fetchAssetCollectionsContaining(asset, with: .album, options: nil)
                            matches.enumerateObjects { collection, _, _ in result.insert(collection.localIdentifier) }
                        }
                        return result
                    }.value
                    albums = [AlbumLink(id: "recent", title: "最近项目", count: store.local.count, symbol: "photo.stack", subset: .recent)] +
                        store.localAlbums.filter { ids.contains($0.localID ?? "") }
                    working = false
                }
        }
    }
    private func set(_ link: AlbumLink) {
        AlbumPreferences.cover(item, for: link, scope: store.visibleScope)
        if let remoteID = item.remote?.id, let api = store.api, !store.offline, !api.session.isReadOnly {
            if let albumID = link.filter["albumId"].flatMap(Int.init) {
                Task {
                    struct PatchCover: Encodable { let coverMediaId: Int }
                    guard api.matchesAccess(store.api) else { return }
                    _ = try? await api.mutate("albums/\(albumID)", PatchCover(coverMediaId: remoteID), method: "PATCH")
                    if api.matchesAccess(store.api) { await store.refreshRemote() }
                }
            } else if let libID = link.filter["libraryId"].flatMap(Int.init) {
                let path = link.filter["folderPath"] ?? ""
                Task {
                    guard api.matchesAccess(store.api) else { return }
                    try? await api.setFolderCover(libraryId: libID, folderPath: path, coverMediaId: remoteID)
                    if api.matchesAccess(store.api) { await store.refreshRemote() }
                }
            }
        }
        completed("已设为「\(link.title)」的封面")
        dismiss()
    }
}
