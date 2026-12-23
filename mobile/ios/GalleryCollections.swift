import SwiftUI
import Photos

enum AlbumPreferences {
    static func key(_ link: AlbumLink, _ scope: UUID?) -> String {
        let owner = link.localID != nil || link.subset != nil ? "device" : (scope?.uuidString ?? "offline")
        return "gallery.\(owner).\(link.id)"
    }
    static func cover(_ item: GalleryItem, for link: AlbumLink, scope: UUID?) {
        let value = link.localID != nil || link.subset != nil ? item.local?.id : item.remote.map { String($0.id) }
        UserDefaults.standard.set(value, forKey: key(link, scope) + ".cover")
    }
}

struct CoverArt: View {
    let item: GalleryItem?
    let title: String
    let subtitle: String
    let symbol: String
    var ratio: CGFloat = 1.12
    var mosaic: [GalleryItem] = []

    @Environment(\.dynamicTypeSize) private var textSize
    var body: some View {
        Color(uiColor: .secondarySystemBackground).aspectRatio(textSize.isAccessibilitySize ? min(1.1, ratio) : ratio, contentMode: .fit)
            .overlay {
                if mosaic.count >= 3 {
                    HStack(spacing: 2) {
                        GalleryImage(item: mosaic[0], cover: true)
                        VStack(spacing: 2) {
                            GalleryImage(item: mosaic[1], cover: true)
                            GalleryImage(item: mosaic[2], cover: true)
                        }
                    }.clipped()
                } else if let item { GalleryImage(item: item, cover: true) }
                else {
                    LinearGradient(colors: [.teal.opacity(0.85), .indigo], startPoint: .topLeading, endPoint: .bottomTrailing)
                        .overlay { Image(systemName: symbol).font(.largeTitle).foregroundStyle(.white.opacity(0.8)).offset(y: -16) }
                }
            }
            .overlay {
                GalleryStyle.gradient
            }
            .overlay(alignment: .bottomLeading) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(.headline).lineLimit(textSize.isAccessibilitySize ? 3 : 2)
                    if !subtitle.isEmpty { Text(subtitle).font(.caption.weight(.medium)).lineLimit(1) }
                }.foregroundStyle(.white).multilineTextAlignment(.leading).padding(13)
            }
            .clipShape(RoundedRectangle(cornerRadius: GalleryStyle.corner, style: .continuous))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(title).accessibilityValue(subtitle)
    }
}

struct AlbumCard: View {
    @Environment(GalleryStore.self) private var store
    let link: AlbumLink
    var ratio: CGFloat = 1.12
    var portrait = false
    @AppStorage("albums.list") private var list = false
    @State private var covers: [GalleryItem] = []
    @AppStorage("albums.collage") private var collage = true
    private var cover: GalleryItem? { covers.first }
    private var subtitle: String { link.locked ? "已上锁 · 点击解锁" : "\(count ?? link.count) 项" }
    @State private var count: Int?
    @State private var unlocking = false
    @AppStorage private var preferred: String

    init(_ link: AlbumLink, scope: UUID?, ratio: CGFloat = 1.12, portrait: Bool = false) {
        self.link = link
        self.ratio = ratio
        self.portrait = portrait
        _preferred = AppStorage(wrappedValue: "", AlbumPreferences.key(link, scope) + ".cover")
    }

    @ViewBuilder private var cardContent: some View {
        if list && !portrait && ratio == 1.12 {
            HStack(spacing:12) {
                Group {
                    if let cover, !link.locked { GalleryImage(item:cover) }
                    else { Image(systemName:link.symbol).foregroundStyle(link.locked ? .orange : .accentColor) }
                }.frame(width:62,height:62).clipShape(.rect(cornerRadius:12))
                VStack(alignment:.leading) {
                    Text(link.title).font(.headline)
                    Text(subtitle).foregroundStyle(.secondary).font(.subheadline)
                }
                Spacer()
                Image(systemName: link.locked ? "lock.fill" : "chevron.right").foregroundStyle(link.locked ? AnyShapeStyle(.orange) : AnyShapeStyle(.tertiary))
            }.contentShape(Rectangle())
        } else if portrait {
            VStack {
                Color.teal.opacity(0.12).frame(width: 82, height: 82)
                    .overlay {
                        if let cover { GalleryImage(item: cover) }
                        else { Image(systemName: link.symbol).font(.title2) }
                    }.clipShape(Circle())
                Text(link.title).font(.subheadline).lineLimit(1)
            }.frame(minWidth: 98)
        } else {
            CoverArt(item: link.locked ? nil : cover, title: link.title,
                     subtitle: subtitle,
                     symbol: link.symbol, ratio: ratio, mosaic: link.locked ? [] : covers)
        }
    }

    var body: some View {
        Group {
            if link.locked {
                Button { unlocking = true } label: { cardContent }
                    .disabled(store.offline || store.api == nil)
            } else {
                NavigationLink { AlbumPhotos(link: link) } label: { cardContent }
            }
        }
        .buttonStyle(.plain)
        .sheet(isPresented: $unlocking) {
            FolderUnlockSheet(folder: link) {}
        }
        .task(id: "\(link.id)-\(store.revision)-\(preferred)-\(link.serverCoverID ?? -1)-\(collage)") {
            covers = []; count = nil
            guard !link.locked else { return }
            let wanted = preferred
            let serverCover = link.serverCoverID
            let limit = wanted.isEmpty && serverCover == nil && !portrait && collage ? 3 : 1
            if let preview = link.preview {
                let featured = preview.first { String($0.id) == wanted }
                covers = (featured.map { [$0] } ?? Array(preview.prefix(limit))).map { GalleryItem(local: nil, remote: $0) }
            } else if link.localID != nil || link.subset != nil || link.members != nil {
                let generation = store.revision
                let result = await Task.detached { [local = store.local, remote = store.remote, offsets = store.localOffsets, link] () -> [GalleryItem] in
                    func lookup(_ id: String) -> LocalPhoto? {
                        if let offsets {
                            guard let i = offsets[id], local.indices.contains(i), local[i].id == id else { return nil }
                            return local[i]
                        }
                        return local.first { $0.id == id }
                    }
                    if let members = link.members {
                        let photos = local.lazy.filter { members.contains("p:" + $0.id) }.prefix(limit)
                        var items: [GalleryItem] = photos.map { GalleryItem(local: $0) }
                        if items.isEmpty {
                            items = remote.lazy.filter { members.contains("n:" + String($0.id)) }.prefix(limit)
                                .map { GalleryItem(local: nil, remote: $0) }
                        }
                        return Array(items)
                    }
                    if let album = link.localID {
                        guard let collection = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [album], options: nil).firstObject else { return [] }
                        let options = UploadModel.mediaFetchOptions(kind: .all, dateRange: .all)
                        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
                        options.fetchLimit = wanted.isEmpty ? limit : 0
                        let assets = PHAsset.fetchAssets(in: collection, options: options)
                        if !wanted.isEmpty, let asset = PHAsset.fetchAssets(withLocalIdentifiers: [wanted], options: nil).firstObject,
                           assets.contains(asset), let photo = lookup(wanted) {
                            return [GalleryItem(local: photo)]
                        }
                        let ids = (0..<min(limit, assets.count)).map { assets.object(at: $0).localIdentifier }
                        return ids.compactMap { id in lookup(id).map { GalleryItem(local: $0) } }
                    }
                    if let subset = link.subset {
                        if !wanted.isEmpty, let photo = lookup(wanted), subset.includes(photo) {
                            return [GalleryItem(local: photo)]
                        }
                        return local.lazy.filter { subset.includes($0) }.prefix(limit).map { GalleryItem(local: $0) }
                    }
                    return []
                }.value
                if !Task.isCancelled && store.revision == generation { covers = result }
            } else if let api = store.api, !store.offline {
                do {
                    let (photos, total) = try await api.covers(link.filter, preferred: Int(wanted) ?? serverCover, count: limit)
                    if !Task.isCancelled && api.matchesAccess(store.api) {
                        count = total
                        covers = photos.map { GalleryItem(local: nil, remote: $0) }
                    }
                } catch {
                    if !Task.isCancelled && api.matchesAccess(store.api) { await store.handle(error, scope: api.session.scope) }
                }
            }
        }
    }
}

private struct CollectionGrid: View {
    @Environment(GalleryStore.self) private var store
    let links: [AlbumLink]
    @Binding var pins: String
    var allowPin = true
    var horizontal = false
    @Environment(\.dynamicTypeSize) private var type
    @AppStorage("albums.list") private var list = false
    @State private var edit: AlbumLink?
    @State private var drop: AlbumLink?
    @State private var dropped = [GalleryItem]()
    @State private var pendingDrop: (id: UUID, values: Set<String>, link: AlbumLink, revision: Int)?
    @State private var deletingAlbum: AlbumLink?
    @State private var shareTarget: ShareTarget?
    @State private var folderCreate: AlbumLink?
    @State private var folderRename: AlbumLink?
    @State private var folderMove: AlbumLink?
    @State private var folderDelete: AlbumLink?
    @State private var folderPrivacy: AlbumLink?
    @State private var toast: String?
    @State private var errorMsg: String?
    private var pinned: Set<String> { Set(pins.split(separator: "\n").map(String.init)) }

    var body: some View {
        let keys = pinned
        let ordered = pins.split(separator:"\n").compactMap { key in links.first { $0.id == key } } + links.filter { !keys.contains($0.id) }
        Group {
            if horizontal {
                LazyHStack(spacing: GalleryStyle.gutter) { cells(ordered, keys) }
            } else {
                LazyVGrid(columns:list ? [GridItem(.flexible())] : [GridItem(.adaptive(minimum: type.isAccessibilitySize ? 245 : 142), spacing: 12)], spacing: 12) {
                    cells(ordered, keys)
                }
            }
        }
        .sheet(item:$edit) { AlbumStudio(original:$0) }
        .task(id: pendingDrop?.id) {
            guard let request = pendingDrop else { return }
            defer { if pendingDrop?.id == request.id { pendingDrop = nil } }
            guard store.revision == request.revision else { return }
            let worker = Task.detached(priority: .userInitiated) { [local = store.local, remote = store.remote, ids = request.values] in
                let items = try GalleryItem.combined(local: local, remote: remote, sort: false, check: Task.checkCancellation)
                return items.filter { ids.contains($0.id) }.sorted {
                    $0.date == $1.date ? $0.id < $1.id : $0.date > $1.date
                }
            }
            let result = await withTaskCancellationHandler {
                try? await worker.value
            } onCancel: { worker.cancel() }
            guard !Task.isCancelled, pendingDrop?.id == request.id, store.revision == request.revision,
                  let result, !result.isEmpty else { return }
            dropped = result
            drop = request.link
        }
        .sheet(item:$drop, onDismiss: { dropped = [] }) { AlbumStudio(items:dropped,destination:$0) }
        .sheet(item: $shareTarget) { CreateShareLinkSheet(target: $0) }
        .sheet(item: $folderCreate) { FolderManageSheet(folder: $0, mode: .createSubfolder) { toast = $0 } }
        .sheet(item: $folderRename) { FolderManageSheet(folder: $0, mode: .rename) { toast = $0 } }
        .sheet(item: $folderMove) { FolderMoveSheet(folder: $0) { toast = $0 } }
        .sheet(item: $folderDelete) { FolderDeleteSheet(folder: $0) { toast = $0 } }
        .sheet(item: $folderPrivacy) { target in
            if let lid = target.filter["libraryId"].flatMap(Int.init) {
                FolderPrivacyRuleSheet(
                    libraryId: lid,
                    folderPath: target.filter["folderPath"] ?? "",
                    title: target.title,
                    existingRule: nil
                ) { msg, _ in toast = msg }
            }
        }
        .confirmationDialog("删除相册「\(deletingAlbum?.title ?? "")」？",
                            isPresented: Binding(get: { deletingAlbum != nil }, set: { if !$0 { deletingAlbum = nil } }),
                            titleVisibility: .visible) {
            Button("删除相册（保留照片）", role: .destructive) {
                if let target = deletingAlbum {
                    deletingAlbum = nil
                    Task {
                        do {
                            try await AlbumMembershipActions.deleteAlbum(target, store: store)
                            toast = "已删除相册「\(target.title)」"
                        } catch { errorMsg = error.localizedDescription }
                    }
                }
            }
            Button("取消", role: .cancel) { deletingAlbum = nil }
        } message: {
            Text("仅删除相册分组，里面的照片与视频原件都会保留。")
        }
        .alert("操作失败", isPresented: Binding(get: { errorMsg != nil }, set: { if !$0 { errorMsg = nil } })) {
            Button("好") { errorMsg = nil }
        } message: { Text(errorMsg ?? "") }
        .galleryToast($toast)
    }

    private func cells(_ ordered: [AlbumLink], _ keys: Set<String>) -> some View {
            ForEach(ordered) { link in
                AlbumCard(link, scope: store.visibleScope, ratio: horizontal ? 1.3 : 1.12)
                    .frame(width: horizontal ? 182 : nil)
                    .overlay(alignment: .topTrailing) {
                        if keys.contains(link.id) {
                            Image(systemName: "pin.fill").font(.caption).padding(7).background(.regularMaterial, in: Circle()).padding(8)
                        }
                    }
                    .draggable("album:" + link.id)
                    .dropDestination(for:String.self) { values, _ in
                        guard let first = values.first else { return false }
                        if first.hasPrefix("album:") {
                            let id = String(first.dropFirst(6))
                            guard keys.contains(id), keys.contains(link.id), id != link.id else { return false }
                            var order = pins.split(separator:"\n").map(String.init)
                            guard let target = order.firstIndex(of:link.id) else { return false }
                            order.removeAll { $0 == id }; order.insert(id,at:target)
                            pins = order.joined(separator:"\n")
                            return true
                        }
                        guard !link.locked, link.editable || link.filter["albumId"] != nil,
                              values.contains(where: { $0.hasPrefix("n:") || $0.hasPrefix("p:") }) else { return false }
                        pendingDrop = (UUID(), Set(values), link, store.revision)
                        return true
                    }
                    .contextMenu {
                        if !link.locked {
                            if link.editable || link.filter["albumId"] != nil {
                                Button("重命名或合并",systemImage:"pencil") { edit = link }
                            }
                            if let aid = link.filter["albumId"].flatMap(Int.init), !store.offline {
                                Button("创建分享链接", systemImage: "link") {
                                    shareTarget = .album(id: aid, title: link.title)
                                }
                            }
                            if let lid = link.filter["libraryId"].flatMap(Int.init), !store.offline {
                                let path = link.filter["folderPath"] ?? ""
                                if !link.unlocked {
                                    Button("创建分享链接", systemImage: "link") {
                                        shareTarget = .folder(libraryId: lid, path: path, title: link.title)
                                    }
                                }
                                Button("新建子文件夹", systemImage: "folder.badge.plus") { folderCreate = link }
                                if !path.isEmpty {
                                    Button("重命名文件夹", systemImage: "pencil") { folderRename = link }
                                    Button("移动文件夹", systemImage: "folder.badge.gearshape") { folderMove = link }
                                }
                                if store.api?.session.isGlobalAdmin == true {
                                    Button("隐私与隐藏设置", systemImage: "lock.shield") { folderPrivacy = link }
                                }
                            }
                            if allowPin {
                                Button(keys.contains(link.id) ? "取消置顶" : "置顶", systemImage: "pin") {
                                    var order = pins.split(separator:"\n").map(String.init)
                                    if keys.contains(link.id) { order.removeAll { $0 == link.id } } else { order.append(link.id) }
                                    pins = order.joined(separator:"\n")
                                }
                            }
                            Button("恢复自动封面", systemImage: "photo") {
                                UserDefaults.standard.removeObject(forKey: AlbumPreferences.key(link, store.visibleScope) + ".cover")
                                if let lid = link.filter["libraryId"].flatMap(Int.init),
                                   let api = store.api, !store.offline {
                                    let path = link.filter["folderPath"] ?? ""
                                    Task {
                                        do {
                                            try await api.setFolderCover(libraryId: lid, folderPath: path, coverMediaId: nil)
                                            await store.refreshRemote()
                                            toast = "已恢复「\(link.title)」默认封面"
                                        } catch { errorMsg = error.localizedDescription }
                                    }
                                }
                            }
                            if link.editable || link.filter["albumId"] != nil {
                                Divider()
                                Button("删除相册", systemImage: "trash", role: .destructive) { deletingAlbum = link }
                            } else if link.filter["libraryId"] != nil,
                                      let path = link.filter["folderPath"], !path.isEmpty, !store.offline {
                                Divider()
                                Button("删除文件夹", systemImage: "trash", role: .destructive) { folderDelete = link }
                            }
                        } else if link.filter["libraryId"] != nil, !store.offline,
                                  store.api?.session.isGlobalAdmin == true {
                            Button("隐私与隐藏设置", systemImage: "lock.shield") { folderPrivacy = link }
                        }
                    }
            }
    }
}

private extension GalleryStore {
    var recent: AlbumLink {
        AlbumLink(id: "recent", title: "最近项目", count: local.count, symbol: "photo.stack", subset: .recent)
    }
}

private enum AlbumSection: String, CaseIterable, Identifiable {
    case recent = "最近项目", pinned = "置顶相册", local = "我的相册", faces = "人物、宠物与地点"
    case network = "NAS 与家庭共享", utilities = "实用工具", media = "媒体类型与系统相册"
    var id: String { rawValue }
    static func sorted(_ value: String) -> [Self] {
        var seen = Set<String>()
        return (value.split(separator: "|").compactMap { Self(rawValue: String($0)) } + allCases)
            .filter { seen.insert($0.rawValue).inserted }
    }
}

private struct AlbumLayoutEditor: View {
    @Environment(\.dismiss) private var dismiss
    @AppStorage("albums.sections") private var order = ""
    @AppStorage("albums.hidden") private var hidden = ""
    @AppStorage("albums.collage") private var collage = true
    private var disabled: Set<String> { Set(hidden.split(separator: "|").map(String.init)) }
    var body: some View {
        NavigationStack {
            List {
                Section {
                    Toggle("自动封面使用拼图", isOn: $collage)
                } footer: { Text("手动选择的封面会保持单张。") }
                Section("拖动排序，轻点眼睛隐藏或显示") {
                    ForEach(AlbumSection.sorted(order)) { group in
                        let visible = !disabled.contains(group.id)
                        Button {
                            var values = disabled
                            if visible { values.insert(group.id) } else { values.remove(group.id) }
                            hidden = values.sorted().joined(separator: "|")
                        } label: {
                            Label(group.rawValue, systemImage: visible ? "eye" : "eye.slash")
                        }.disabled(visible && disabled.count >= AlbumSection.allCases.count - 1)
                            .accessibilityValue(visible ? "显示" : "隐藏")
                    }.onMove { from, to in
                        var list = AlbumSection.sorted(order)
                        list.move(fromOffsets: from, toOffset: to)
                        order = list.map(\.id).joined(separator: "|")
                    }
                }
                Button("恢复默认布局") { order = ""; hidden = ""; collage = true }
            }.environment(\.editMode, .constant(.active))
                .navigationTitle("自定义相册").navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("完成") { dismiss() } }
        }
    }
}

/// A quiet entry card for secondary destinations and empty-state actions on the albums page.
private struct AlbumsRow: View {
    let title: String
    let subtitle: String
    let symbol: String
    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: symbol).font(.title3).foregroundStyle(.tint).frame(width: 30)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.headline).foregroundStyle(Color(uiColor: .label))
                Text(subtitle).font(.footnote).foregroundStyle(Color(uiColor: .secondaryLabel))
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 4)
            Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
        }
        .padding(.horizontal, GalleryStyle.inset).padding(.vertical, 12)
        .background(Color(uiColor: .secondarySystemBackground), in: .rect(cornerRadius: GalleryStyle.corner))
        .contentShape(Rectangle())
    }
}

struct AlbumsHome: View {
    #if targetEnvironment(simulator)
    @State private var testPage:LibraryShortcuts.SectionLink?
    #endif
    @Environment(GalleryStore.self) private var store
    @AppStorage("gallery.local.pins") private var pins = ""
    @State private var nasPins = ""
    @State private var create = false
    @State private var editingLayout = false
    @State private var unlockFolder: AlbumLink?
    @State private var treeCreateFolder: AlbumLink?
    @State private var treeRenameFolder: AlbumLink?
    @State private var treeMoveFolder: AlbumLink?
    @State private var treeDeleteFolder: AlbumLink?
    @State private var treePrivacyFolder: AlbumLink?
    @State private var treeShareTarget: ShareTarget?
    @State private var treeToast: String?
    @AppStorage("albums.sections") private var order = ""
    @AppStorage("albums.hidden") private var hidden = ""
    @AppStorage("albums.list") private var list = false
    @AppStorage("albums.folderTree") private var folderTreeMode = false
    @AppStorage("gallery.appearance") private var appearance = AppearanceMode.system
    private var localPinned: Set<String> { Set(pins.split(separator:"\n").map(String.init)) }
    private var nasPinned: Set<String> { Set(nasPins.split(separator:"\n").map(String.init)) }
    private var favorites: AlbumLink { AlbumLink(id:"favorites",title:"NAS 收藏",count:0,symbol:"heart",filter:["favorite":"1"]) }
    private var nasKey: String { "gallery.pins." + (store.visibleScope?.uuidString ?? "") }

    private var visible: [AlbumSection] {
        let disabled = Set(hidden.split(separator: "|").map(String.init))
        return AlbumSection.sorted(order).filter { !disabled.contains($0.id) }
    }

    @ViewBuilder private func module(_ group: AlbumSection) -> some View {
        let localIDs = localPinned, nasIDs = nasPinned
        let showPins = visible.contains(.pinned)
        switch group {
        case .recent:
            if !store.local.isEmpty {
                AlbumCard(store.recent, scope: nil, ratio: 2.12)
            } else if !store.canRead {
                Button { store.tab = .account } label: {
                    CoverArt(item: nil, title: "查看本机相册", subtitle: "管理照片访问权限",
                             symbol: "rectangle.stack", ratio: 2.12)
                }.buttonStyle(.plain)
            } else if store.loadingLocal { GridLoading() }
        case .pinned:
            let pinned = store.localAlbums.filter { localIDs.contains($0.id) }
            let online = ([favorites] + store.albums + store.folders).filter { nasIDs.contains($0.id) }
            if !pinned.isEmpty || (store.api != nil && !online.isEmpty) {
                Text(group.rawValue).galleryHeading()
                ScrollView(.horizontal) {
                    HStack(spacing: GalleryStyle.gutter) {
                        CollectionGrid(links: pinned, pins: $pins, horizontal: true)
                        if store.api != nil { CollectionGrid(links: online, pins: $nasPins, horizontal: true) }
                    }
                }.scrollIndicators(.hidden)
            }
        case .local, .media:
            let personal = group == .local
            if personal {
                NavigationLink { SmartAlbums() } label: {
                    AlbumsRow(title: "智能相册", subtitle: "按条件自动更新", symbol: "wand.and.stars")
                }.buttonStyle(.plain)
            }
            let items = store.localAlbums.filter {
                ($0.symbol == "photo.stack") == personal && (!showPins || !localIDs.contains($0.id))
            }
            if !items.isEmpty {
                Text(group.rawValue).galleryHeading()
                CollectionGrid(links: items, pins: $pins)
            } else if personal && store.canRead && store.localAlbums.allSatisfy({ $0.symbol != "photo.stack" }) {
                Button { create = true } label: {
                    AlbumsRow(title: "新建相册", subtitle: "把照片收在一起，原件不会移动", symbol: "plus.rectangle.on.rectangle")
                }.buttonStyle(.plain)
            }
        case .faces:
            let portraits = store.discovery.people
            let pets = store.intelligence.topics.filter { $0.topic == .pets || $0.topic == .animals }.map(\.link)
            let places = store.discovery.cities
            if !portraits.isEmpty || !pets.isEmpty || !places.isEmpty {
                Text(group.rawValue).galleryHeading()
                ScrollView(.horizontal) {
                    LazyHStack(alignment: .top, spacing: 9) {
                        ForEach(portraits + pets + places) { link in
                            AlbumCard(link, scope: store.visibleScope, portrait: true)
                        }
                    }
                }.scrollIndicators(.hidden)
            }
        case .utilities:
            Text(group.rawValue).galleryHeading()
            LibraryShortcuts(links: [.insights, .space, .offline, .privateAlbum, .trash], list: true)
        case .network:
            Text(group.rawValue).galleryHeading()
            if store.api != nil {
                    LibraryShortcuts(links: [.family, .people])
                    CollectionGrid(links:([favorites]+store.albums).filter { !showPins || !nasIDs.contains($0.id) },pins:$nasPins)
                    Text("NAS 整理与外链").font(.title3.bold())
                    LazyVGrid(columns:[GridItem(.adaptive(minimum:145), spacing: 10)], spacing: 10) {
                        NavigationLink { TagsManagerView() } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "tag.fill").font(.callout.weight(.semibold)).foregroundStyle(.tint)
                                Text("标签管理").font(.subheadline.weight(.medium)).foregroundStyle(.primary)
                                Spacer(minLength: 0)
                                Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                            }
                            .padding(.horizontal, 12).padding(.vertical, 11)
                            .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                        }.buttonStyle(.plain).disabled(store.offline)
                        ForEach(OrganizeBrowser.Kind.allCases) { kind in
                            NavigationLink { OrganizeBrowser(kind:kind) } label: {
                                HStack(spacing: 8) {
                                    Image(systemName: kind.icon).font(.callout.weight(.semibold)).foregroundStyle(.tint)
                                    Text(kind.rawValue).font(.subheadline.weight(.medium)).foregroundStyle(.primary)
                                    Spacer(minLength: 0)
                                    Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                                }
                                .padding(.horizontal, 12).padding(.vertical, 11)
                                .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                            }.buttonStyle(.plain).disabled(store.offline)
                        }
                    }
                    if !store.folders.isEmpty {
                        HStack {
                            Text("NAS 文件夹").galleryHeading()
                            Spacer()
                            if store.hasUnlockedFolders {
                                Button("重新锁定", systemImage: "lock.fill") {
                                    store.lockAllPrivacyFolders()
                                }.font(.caption.weight(.medium)).buttonStyle(.bordered).tint(.orange)
                            }
                            Picker("目录视图", selection: $folderTreeMode) {
                                Image(systemName: "square.grid.2x2").tag(false)
                                Image(systemName: "list.bullet.indent").tag(true)
                            }.pickerStyle(.segmented).frame(width: 96)
                        }
                        if folderTreeMode {
                            VStack(spacing: 0) {
                                ForEach(store.folders) { link in
                                    Group {
                                        if link.locked {
                                            Button { unlockFolder = link } label: {
                                                HStack(spacing: 8) {
                                                    Image(systemName: "lock.fill").foregroundStyle(.orange)
                                                    Text(link.title).foregroundStyle(.primary).lineLimit(1)
                                                    Spacer()
                                                    Text("已上锁 · 解锁").font(.caption).foregroundStyle(.orange)
                                                    Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                                                }
                                                .padding(.leading, CGFloat(min(link.depth, 6)) * 16 + 12)
                                                .padding(.trailing, 12).padding(.vertical, 10)
                                                .contentShape(Rectangle())
                                            }.buttonStyle(.plain).disabled(store.offline)
                                        } else {
                                            NavigationLink { AlbumPhotos(link: link) } label: {
                                                HStack(spacing: 8) {
                                                    Image(systemName: link.symbol)
                                                        .foregroundStyle(link.unlocked ? .orange : .accentColor)
                                                    Text(link.title).foregroundStyle(.primary).lineLimit(1)
                                                    Spacer()
                                                    Text("\(link.count)")
                                                        .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                                                    Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                                                }
                                                .padding(.leading, CGFloat(min(link.depth, 6)) * 16 + 12)
                                                .padding(.trailing, 12).padding(.vertical, 10)
                                                .contentShape(Rectangle())
                                            }.buttonStyle(.plain)
                                        }
                                    }
                                    .contextMenu {
                                        if let lid = link.filter["libraryId"].flatMap(Int.init), !store.offline {
                                            let path = link.filter["folderPath"] ?? ""
                                            if link.locked {
                                                Button("解锁文件夹", systemImage: "lock.open") { unlockFolder = link }
                                                if store.api?.session.isGlobalAdmin == true {
                                                    Button("隐私与隐藏设置", systemImage: "lock.shield") { treePrivacyFolder = link }
                                                }
                                            } else {
                                                if !link.unlocked {
                                                    Button("创建分享链接", systemImage: "link") {
                                                        treeShareTarget = .folder(libraryId: lid, path: path, title: link.title)
                                                    }
                                                }
                                                Button("新建子文件夹", systemImage: "folder.badge.plus") { treeCreateFolder = link }
                                                if !path.isEmpty {
                                                    Button("重命名文件夹", systemImage: "pencil") { treeRenameFolder = link }
                                                    Button("移动文件夹", systemImage: "folder.badge.gearshape") { treeMoveFolder = link }
                                                }
                                                if store.api?.session.isGlobalAdmin == true {
                                                    Button("隐私与隐藏设置", systemImage: "lock.shield") { treePrivacyFolder = link }
                                                }
                                                if !path.isEmpty {
                                                    Divider()
                                                    Button("删除文件夹", systemImage: "trash", role: .destructive) { treeDeleteFolder = link }
                                                }
                                            }
                                        }
                                    }
                                    Divider().padding(.leading, CGFloat(min(link.depth, 6)) * 16 + 12)
                                }
                            }
                            .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: GalleryStyle.corner, style: .continuous))
                        } else {
                            CollectionGrid(links: store.folders.filter { !showPins || !nasIDs.contains($0.id) }, pins: $nasPins)
                        }
                    }
                    if let message = store.message { Text(message).foregroundStyle(.secondary) }
                } else {
                    NavigationLink { NASManager() } label: {
                        AlbumsRow(title: "连接 NAS 相册", subtitle: "浏览家中 NAS 的图库、文件夹与家庭共享",
                                  symbol: "externaldrive.connected.to.line.below")
                    }.buttonStyle(.plain)
                }
        }
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                ForEach(visible) { module($0) }
            }.padding(.horizontal, GalleryStyle.inset).padding(.bottom, 16)
        }
        .background(appearance.isOLED ? Color.black : Color.clear)
        .navigationTitle("相册")
        .galleryLegacyBarBackground(.thinMaterial)
        .sheet(isPresented: $editingLayout) { AlbumLayoutEditor() }
        #if targetEnvironment(simulator)
        .navigationDestination(item:$testPage){$0.destination}
        .onAppear{
            let route=ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"] ?? ""
            testPage=["ledger":.ledger,"travel":.travel,"year":.year,"smart":.smart,"people":.people,"insights":.insights,"family":.family,"offline":.offline,"space":.space,"private":.privateAlbum][route]
        }
        #endif
        .toolbar {
            Button("自定义布局", systemImage: "slider.horizontal.3") { editingLayout = true }
            Button(list ? "网格" : "列表",systemImage:list ? "square.grid.2x2" : "list.bullet") { list.toggle() }
            Button("新建相册",systemImage:"plus") { create = true }.disabled(!store.canRead && store.api == nil)
        }
        .sheet(isPresented:$create) { AlbumStudio() }
        .sheet(item: $unlockFolder) { FolderUnlockSheet(folder: $0) {} }
        .sheet(item: $treeShareTarget) { CreateShareLinkSheet(target: $0) }
        .sheet(item: $treeCreateFolder) { FolderManageSheet(folder: $0, mode: .createSubfolder) { treeToast = $0 } }
        .sheet(item: $treeRenameFolder) { FolderManageSheet(folder: $0, mode: .rename) { treeToast = $0 } }
        .sheet(item: $treeMoveFolder) { FolderMoveSheet(folder: $0) { treeToast = $0 } }
        .sheet(item: $treeDeleteFolder) { FolderDeleteSheet(folder: $0) { treeToast = $0 } }
        .sheet(item: $treePrivacyFolder) { target in
            if let lid = target.filter["libraryId"].flatMap(Int.init) {
                FolderPrivacyRuleSheet(
                    libraryId: lid,
                    folderPath: target.filter["folderPath"] ?? "",
                    title: target.title,
                    existingRule: nil
                ) { msg, _ in treeToast = msg }
            }
        }
        .galleryToast($treeToast)
        .onAppear { nasPins = UserDefaults.standard.string(forKey: nasKey) ?? "" }
        .onChange(of: store.sync.layoutRevision) { _, _ in nasPins = UserDefaults.standard.string(forKey: nasKey) ?? "" }
        .onChange(of: nasPins) { _, value in
            if store.api != nil, (UserDefaults.standard.string(forKey: nasKey) ?? "") != value {
                UserDefaults.standard.set(value, forKey: nasKey)
                store.sync.layoutChanged()
            }
        }
        .refreshable { await store.refreshRemote() }
    }
}

enum ExploreSearch {
    /// iOS 26 docks a search-role tab's field at the bottom of the screen. Use it for Explore
    /// there; earlier systems keep the inline field and the search sheet on the photos page.
    static var native: Bool {
        if #available(iOS 26, *) { true } else { false }
    }
}

extension EnvironmentValues {
    /// True when the tab view owns Explore's search field (iPhone tab layout on iOS 26).
    @Entry var exploreSearchHosted = false
}

private struct ExploreNativeSearch: ViewModifier {
    let active: Bool
    @Binding var text: String
    let prompt: String
    var focus: FocusState<Bool>.Binding
    let submit: () -> Void
    func body(content: Content) -> some View {
        if #available(iOS 26, *), active {
            content
                .searchable(text: $text, placement: .navigationBarDrawer(displayMode: .always), prompt: Text(prompt))
                .searchFocused(focus)
                .onSubmit(of: .search, submit)
        } else { content }
    }
}

struct ExploreHome: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.exploreSearchHosted) private var hosted
    var searchOnly = false
    var smartSearch: SearchPreset?
    var smartScope: UUID?
    @FocusState private var focus: Bool
    @State private var search = PhotoSearch()
    @State private var customize = false
    @State private var categories = [AlbumLink]()
    @State private var years = [AlbumLink]()
    private var native: Bool { ExploreSearch.native && !searchOnly }
    private func apply(_ text: String) {
        guard text != search.draft.text else { return }
        search.draft.text = text
        if text.isEmpty && search.draft.facets.isEmpty { search.reset() }
        else { search.run(store, typing: true) }
    }
    private var prompt: String {
        search.draft.mode == 2 ? "海边的日落" : search.draft.mode == 1 ? "文件名、标签或地点" : "日期、场景、图片中的文字"
    }
    var body: some View {
        GalleryWall(grid: search.grid, paging: ViewerPaging(snapshot: { search.grid }, available: { previous in
            (previous ? search.earlierPages : search.more) > 0
        }, load: { previous in await search.nextPage(store, newer: previous) }), bulk: search.selection(store), nextPage: search.more > 0 ? { search.run(store, append: true) } : nil,
                    highlight: search.highlight, availability: search.availability) {
            LazyVStack(alignment: .leading, spacing: 16) {
                SearchOptions(model: search, years: years, focus: $focus, nativeField: native)
                if !search.started && !search.loading && search.draft.title.isEmpty {
                    if !searchOnly {
                        SmartExplore(albumYears: years, categories: categories)
                        if let issue = store.studioIssue { Text(issue).font(.footnote).foregroundStyle(.secondary) }
                    } else {
                        ForEach([ExploreModule.memories, .years, .categories, .cities]) { module in
                            ExploreCollection(module: module, years: years, categories: categories)
                        }
                    }
                    if !store.canRead && store.api == nil {
                        ContentUnavailableView("探索照片与视频", systemImage: "sparkle.magnifyingglass",
                            description: Text("允许本机照片访问，或连接 NAS，按时间、人物和地点查找照片。"))
                    }
                    if !store.canRead || store.api == nil {
                        Button {
                            store.tab = .account
                        } label: {
                            Label(!store.canRead ? "管理照片访问权限" : "连接 NAS，探索人物与地点", systemImage: "person.crop.circle")
                        }.buttonStyle(.bordered)
                    }
                }
                if let message = store.message { Text(message).font(.footnote) }
            }.padding(.horizontal).padding(.bottom, 20)
        } footer: {
            if search.loading && search.started { ProgressView("正在查询更多结果…") }
            if search.more > 0 {
                Button("继续加载 NAS 结果 · 剩余 \(search.more) 项") { search.run(store, append: true) }
                    .disabled(search.loading).padding()
            }
        }
        .scrollDismissesKeyboard(.interactively)
        .modifier(ExploreNativeSearch(
            active: native && !hosted,
            text: Binding(get: { search.draft.text }, set: apply),
            prompt: prompt, focus: $focus,
            submit: { focus = false; search.run(store) }))
        .onChange(of: store.exploreQuery) { _, text in if hosted { apply(text) } }
        .onChange(of: store.exploreSubmitTick) { _, _ in if hosted { search.run(store) } }
        .onChange(of: search.draft.text) { _, text in
            // Suggestions and restored searches edit the draft; keep the docked field in step.
            if hosted, store.exploreQuery != text { store.exploreQuery = text }
        }
        .onChange(of: store.pendingSearchFocus, initial: true) { _, pending in
            guard pending, native, !hosted else { return }
            store.pendingSearchFocus = false
            focus = true
        }
        .navigationTitle(searchOnly ? "搜索" : "探索")
        .toolbar {
            if !searchOnly && !search.started {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("自定义探索", systemImage: "slider.horizontal.3") { customize = true }
                }
            }
        }
        .sheet(isPresented: $customize) { ExploreLayoutEditor() }
        // Browse pages (相册, 探索, 我的) share large titles; the search sheet stays compact.
        .navigationBarTitleDisplayMode(searchOnly ? .inline : .large)
        .refreshable { await store.refreshRemote() }
        .onAppear {
            search.restore(store)
            focus = searchOnly && !search.started && smartSearch == nil
            if let smartSearch, smartScope == store.visibleScope, !search.started {
                search.draft = smartSearch
                search.run(store)
            }
            if hosted { store.exploreQuery = search.draft.text }
        }
        .onDisappear { search.cancel() }
        .onChange(of: store.status) { _, _ in search.reset() }
        .onChange(of: store.visibleScope) { _, _ in
            search.reset(); search.draft = SearchPreset(); search.restore(store)
        }
        .onChange(of: store.offline) { _, offline in
            if !search.loading && search.started && search.draft.mode != 0 {
                if offline { search.run(store) } else { search.reset() }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .NSCalendarDayChanged)) { _ in
            if smartSearch != nil && smartScope == store.visibleScope && search.started { search.run(store) }
        }
        .onChange(of: store.changeGeneration) { _, _ in
            if search.started || search.loading {
                if search.draft.mode == 0 { search.run(store, typing: true) }
                else { search.reset() }
            }
        }
        .onChange(of: store.insights.running) { _, running in
            if !running && search.started && search.draft.mode == 0 { search.run(store, typing: true) }
        }
        .onChange(of: store.localGeneration) { _, _ in
            if search.started && search.draft.mode == 0 { search.run(store, typing: true) }
        }
        #if targetEnvironment(simulator)
        .onChange(of: store.local.count, initial: true) { _, count in
            if count > 0, ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"] == "search" {
                search.draft.text = "2012"
                Task { @MainActor in await Task.yield(); search.run(store, typing: true) }
            }
        }
        #endif
        .task(id: store.revision) {
            let cards = await Task.detached { [local = store.local] in
                var counts = [Int: Int]()
                let calendar = Calendar.current
                for photo in local where photo.date != .distantPast {
                    counts[calendar.component(.year, from: photo.date), default: 0] += 1
                }
                let years = counts.keys.sorted(by: >).map { year in
                    AlbumLink(id: "year-\(year)", title: "\(year)年", count: counts[year] ?? 0, symbol: "calendar", subset: .year(year))
                }
                let options: [(String, String, LocalSubset)] = [
                    ("收藏","heart",.favorites), ("视频","video",.videos), ("实况照片","livephoto",.live),
                    ("屏幕快照","rectangle.dashed",.screenshots), ("照片","photo",.photos)
                ]
                let categories = options.compactMap { title, icon, subset -> AlbumLink? in
                    let count = local.lazy.filter { subset.includes($0) }.count
                    return count == 0 ? nil : AlbumLink(id: icon, title: title, count: count, symbol: icon, subset: subset)
                }
                return (years, categories)
            }.value
            if !Task.isCancelled { years = cards.0; categories = cards.1 }
        }
    }

}

#Preview("相册封面") {
    CoverArt(item: nil, title: "最近项目", subtitle: "128 项", symbol: "photo.stack").padding()
}

struct ExploreCollection: View {
    @Environment(GalleryStore.self) private var store
    let module: ExploreModule
    let years: [AlbumLink]
    let categories: [AlbumLink]

    @ViewBuilder var body: some View {
        switch module {
        case .memories where !store.discovery.memories.isEmpty:
            Text(store.discovery.nearby ? "往年此时" : "那年今日").galleryHeading()
            ForEach(store.discovery.memories) { link in AlbumCard(link, scope: store.visibleScope, ratio: 2.18) }
        case .years where !years.isEmpty:
            Text("按年回顾").galleryHeading()
            ScrollView(.horizontal) {
                LazyHStack(spacing: GalleryStyle.gutter) {
                    ForEach(years) { link in AlbumCard(link, scope: nil, ratio: 1.5).frame(width: 238) }
                }
            }.scrollIndicators(.hidden)
        case .categories where !categories.isEmpty:
            Text("本机精选").galleryHeading()
            CollectionGrid(links: categories, pins: .constant(""), allowPin: false)
        case .cities where !store.discovery.cities.isEmpty:
            Text("地点").galleryHeading()
            CollectionGrid(links: store.discovery.cities, pins: .constant(""), allowPin: false)
        default: EmptyView()
        }
    }
}
