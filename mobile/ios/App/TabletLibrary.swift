import AVFoundation
import CoreTransferable
import ImageIO
import Photos
import SwiftUI
import UniformTypeIdentifiers

// In-app drags contain no photo bytes. Accept only photo IDs from the still-visible grid.
struct AlbumDrag: Codable, Transferable, Sendable {
    let grid: UUID
    let ids: [String]
    static var transferRepresentation: some TransferRepresentation {
        CodableRepresentation(contentType: .json).visibility(.ownProcess)
    }
}

struct AlbumDrop: Identifiable {
    let id = UUID()
    let target: AlbumLink
    let payloads: [AlbumDrag]
}

struct DropPreview: View {
    let items: [GalleryItem]
    let target: AlbumLink
    var copying = false
    var duplicates: Int?
    private var destination: String {
        if let path = target.filter["folderPath"], !path.isEmpty { return path }
        return target.title
    }

    var body: some View {
        Section {
            HStack(spacing: 5) {
                ForEach(items.prefix(6)) { item in
                    GalleryImage(item: item)
                        .aspectRatio(1, contentMode: .fit)
                        .frame(maxWidth: 66, maxHeight: 66)
                        .clipShape(.rect(cornerRadius: 7))
                }
                if items.count > 6 { Text("+\(items.count - 6)").font(.caption).lineLimit(1) }
            }.accessibilityHidden(true)
            Label(destination, systemImage: target.symbol).font(.headline)
            if target.folderDestination {
                Text(copying ? "将在 NAS 建立副本，源文件保留。" : "将移动 NAS 原件，原目录不再保留这些文件。")
            } else if let duplicates {
                Text("预计新增 \(items.count - duplicates) 项，已有 \(duplicates) 项。仅更新相册归属，原件保留在原处。")
            } else {
                ProgressView("正在核对已在相册中的项目…")
            }
        } header: {
            Text("预览 · \(items.count) 项 · 视频 \(items.lazy.filter(\.video).count) · 实况 \(items.lazy.filter(\.live).count)")
        }
    }
}

struct AlbumDropZone: ViewModifier {
    @Environment(GalleryStore.self) private var store
    let album: AlbumLink
    @State private var hovered = false

    @ViewBuilder func body(content: Content) -> some View {
        if album.acceptsDrop(online: store.api?.session.isReadOnly == false && !store.offline) {
            content
                .contentShape(Rectangle())
                .background(hovered ? Color.accentColor.opacity(0.16) : .clear, in: .rect(cornerRadius: 10))
                .dropDestination(for: AlbumDrag.self) { values, _ in
                    guard !values.isEmpty else { return false }
                    store.albumDrop = AlbumDrop(target: album, payloads: values)
                    return true
                } isTargeted: { hovered = $0 }
                .accessibilityHint("可拖入同一图库的项目，保存前可确认")
        } else { content }
    }
}

enum SidebarTool: String, Hashable, Identifiable {
    case tags, shares, offline, serverControl
    var id: String { rawValue }
}

private enum SideDestination: Hashable {
    case main(GalleryTab), album(String), tool(SidebarTool)
}

struct GallerySidebar: View {
    @Environment(GalleryStore.self) private var store
    @EnvironmentObject private var work: UploadModel
    @Binding var albumID: String?
    @Binding var tool: SidebarTool?
    @State private var unlockingFolder: AlbumLink?
    @AppStorage("gallery.sidebarWidth") private var sidebarWidth = 238.0

    var body: some View {
        List(selection: Binding<SideDestination?>(get: {
            if let tool { return .tool(tool) }
            if store.tab == .albums, let albumID { return .album(albumID) }
            return .main(store.tab)
        }, set: { destination in
            switch destination {
            case .main(let tab):
                tool = nil
                albumID = nil
                store.tab = tab
            case .album(let id):
                tool = nil
                albumID = id
                store.tab = .albums
            case .tool(let next):
                albumID = nil
                tool = next
            case nil: break
            }
        })) {
            Label("照片", systemImage: "photo.on.rectangle.angled").tag(SideDestination.main(.photos))
                .accessibilityIdentifier("sidebar.photos")
            Label("相册", systemImage: "rectangle.stack").tag(SideDestination.main(.albums))
                .accessibilityIdentifier("sidebar.albums")
            Label("探索", systemImage: "sparkle.magnifyingglass").tag(SideDestination.main(.discover))
                .accessibilityIdentifier("sidebar.discover")
            Label("我的", systemImage: "person.crop.circle").badge(work.failures.count).tag(SideDestination.main(.account))
                .accessibilityIdentifier("sidebar.account")
            if store.api != nil && !store.offline {
                Section("整理与外链") {
                    Label("标签管理", systemImage: "tag").tag(SideDestination.tool(.tags))
                    Label("公开分享外链", systemImage: "link").tag(SideDestination.tool(.shares))
                    Label("下载与离线", systemImage: "arrow.down.circle").tag(SideDestination.tool(.offline))
                    Label("NAS 控制台", systemImage: "server.rack").tag(SideDestination.tool(.serverControl))
                    if store.hasUnlockedFolders {
                        Button("重新锁定隐私目录", systemImage: "lock.fill") {
                            store.lockAllPrivacyFolders()
                        }
                        .foregroundStyle(.orange)
                    }
                }
            }
            albums("本机相册", store.localAlbums)
            albums("NAS 相册", store.albums)
            folderSection("NAS 文件夹", store.folders)
        }.navigationTitle("Lumina").listStyle(.sidebar)
            .navigationSplitViewColumnWidth(min: 196, ideal: sidebarWidth, max: 360)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu("调整侧栏宽度", systemImage: "rectangle.split.3x1") {
                        Picker("侧栏宽度", selection: $sidebarWidth) {
                            Text("紧凑").tag(196.0)
                            Text("标准").tag(238.0)
                            Text("宽松").tag(304.0)
                            Text("宽幅").tag(360.0)
                        }
                    }.accessibilityIdentifier("gallery.sidebar.width")
                }
            }
            .onChange(of: store.visibleScope) { _, _ in albumID = nil; tool = nil }
            .onChange(of: store.tab) { _, tab in if tab != .albums { albumID = nil } }
            .sheet(item: $unlockingFolder) { locked in
                FolderUnlockSheet(folder: locked) {
                    tool = nil
                    albumID = locked.id
                    store.tab = .albums
                }
            }
    }

    @ViewBuilder private func albums(_ title: String, _ links: [AlbumLink]) -> some View {
        if !links.isEmpty {
            Section(title) {
                ForEach(links) { link in
                    Label(link.title, systemImage: link.symbol).badge(link.count)
                        .modifier(AlbumDropZone(album: link))
                        .tag(SideDestination.album(link.id)).disabled(link.locked)
                }
            }
        }
    }

    @ViewBuilder private func folderSection(_ title: String, _ links: [AlbumLink]) -> some View {
        if !links.isEmpty {
            Section(title) {
                ForEach(links) { link in
                    if link.locked {
                        Button {
                            unlockingFolder = link
                        } label: {
                            HStack {
                                Label(link.title, systemImage: "lock.fill")
                                    .padding(.leading, CGFloat(min(link.depth, 4)) * 10)
                                Spacer()
                                Text("点击解锁").font(.caption2).foregroundStyle(.secondary)
                            }
                        }
                        .foregroundStyle(.primary)
                    } else {
                        Label(link.title, systemImage: link.unlocked ? "lock.open.fill" : link.symbol)
                            .padding(.leading, CGFloat(min(link.depth, 4)) * 10)
                            .badge(link.count)
                            .modifier(AlbumDropZone(album: link))
                            .tag(SideDestination.album(link.id))
                    }
                }
            }
        }
    }
}

@MainActor @Observable final class PhotoWindows {
    struct Entry {
        let scope: UUID?
        let item: GalleryItem
        let album: AlbumLink?
    }
    static let shared = PhotoWindows()
    private(set) var entries = [UUID: Entry]()
    func register(_ item: GalleryItem, scope: UUID?, album: AlbumLink?) -> UUID {
        let id = UUID()
        entries[id] = Entry(scope: scope, item: item, album: album)
        return id
    }
    func remove(_ id: UUID) { entries[id] = nil }
    func dismissRemote(_ scope: UUID) { entries = entries.filter { $0.value.scope != scope || $0.value.item.remote == nil } }
}

// A full-screen editor also triggers onDisappear. Keep the photo while the scene owns this object.
@MainActor private final class PhotoWindowLifetime: ObservableObject {
    var id: UUID?
    deinit {
        guard let id else { return }
        Task { @MainActor in PhotoWindows.shared.remove(id) }
    }
}

// iPadOS may reconnect a secondary scene after this process was terminated.
// A window stores only an opaque identifier. If its in-memory entry is gone,
// start a normal library instead of reopening a previous account's photo.
struct PhotoWindowContent: View {
    let id: UUID?
    @State private var restoreLibrary: Bool

    init(id: UUID?) {
        self.id = id
        _restoreLibrary = State(initialValue: id.flatMap { PhotoWindows.shared.entries[$0] } == nil)
    }

    var body: some View {
        if restoreLibrary { GalleryRoot() }
        else { IndependentPhoto(id: id) }
    }
}

struct IndependentPhoto: View {
    @StateObject private var lifetime = PhotoWindowLifetime()
    @Environment(\.dismissWindow) private var dismissWindow
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    let id: UUID?
    private let store = GalleryStore.shared

    private func close() {
        guard let id else { dismiss(); return }
        PhotoWindows.shared.remove(id)
        dismissWindow(id: "photo-window", value: id)
    }

    private func available(_ local: LocalPhoto) -> Bool {
        let permission = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard permission == .authorized || permission == .limited else { return false }
        return PHAsset.fetchAssets(withLocalIdentifiers: [local.id], options: nil).count > 0
    }

    var body: some View {
        Group {
            if let id, let entry = PhotoWindows.shared.entries[id], entry.scope == store.visibleScope,
               entry.item.remote == nil || store.api?.session.isLocked == false,
               entry.item.local == nil || store.canRead {
                GalleryViewer(selection: ViewerSelection(id: entry.item.id, items: [entry.item], index: 0),
                              album: entry.album, closeWindow: close, moved: { _ in })
            } else {
                ContentUnavailableView {
                    Label("照片不可用", systemImage: "photo")
                } actions: { Button("关闭窗口") { close() } }
            }
        }.environment(store).environmentObject(TransferAutomation.shared.work)
            .protectAppSnapshot()
            .onChange(of: store.relockID) { _, _ in
                if let id, PhotoWindows.shared.entries[id] == nil { close() }
            }
            .onChange(of: id, initial: true) { _, value in lifetime.id = value }
            .onChange(of: store.visibleScope) { _, _ in close() }
            .onChange(of: store.status) { _, _ in close() }
            .task(id: phase) {
                guard phase == .active, let id, let entry = PhotoWindows.shared.entries[id] else { return }
                if let local = entry.item.local, !available(local) { close(); return }
                guard entry.item.remote != nil else { return }
                guard let session = store.api?.session, session.scope == entry.scope else { close(); return }
                if session.isLocked {
                    close()
                    await store.forget(session, expired: true)
                    return
                }
                await store.renewIfNeeded()
            }
            .onChange(of: store.localGeneration) { _, _ in
                guard let id, let local = PhotoWindows.shared.entries[id]?.item.local else { return }
                if !available(local) { close() }
            }
            .task(id: store.api?.session) {
                guard let session = store.api?.session else { return }
                do { try await Task.sleep(for: .seconds(max(0, session.expires.timeIntervalSinceNow))) }
                catch { return }
                if store.api?.session == session && session.expires <= Date() { await store.forget(session, expired: true) }
            }
    }
}

struct TabletClick: ViewModifier {
    let enabled: Bool
    let single: () -> Void
    let double: () -> Void
    @ViewBuilder func body(content: Content) -> some View {
        if enabled {
            content.hoverEffect(.highlight)
                .highPriorityGesture(SpatialTapGesture(count: 2).exclusively(before: SpatialTapGesture()).onEnded { gesture in
                    switch gesture {
                    case .first: double()
                    case .second: single()
                    }
                })
        } else { content }
    }
}

private final class DroppedMedia: Transferable, Sendable, Identifiable {
    let id = UUID()
    let url: URL
    let movie: Bool
    private let directory: URL
    init(file: URL, movie: Bool) throws {
        let destination = try mediaDirectory()
        let copy = destination.appending(path: file.lastPathComponent)
        do {
            try FileManager.default.copyItem(at: file, to: copy)
            try FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: copy.path)
        } catch {
            try? FileManager.default.removeItem(at: destination)
            throw error
        }
        self.movie = movie
        self.directory = destination
        self.url = copy
    }
    deinit { try? FileManager.default.removeItem(at: directory) }

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { file in try Self(file: file.file, movie: false) }
        FileRepresentation(importedContentType: .movie) { file in try Self(file: file.file, movie: true) }
    }
    func validate() async throws {
        let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        guard values.isRegularFile == true, values.isSymbolicLink != true else { throw TransferError.unsupported }
        if movie {
            guard try await AVURLAsset(url: url).load(.isPlayable) else { throw TransferError.unsupported }
        } else {
            guard let source = CGImageSourceCreateWithURL(url as CFURL, nil), CGImageSourceGetCount(source) > 0
            else { throw TransferError.unsupported }
        }
    }
}

struct TabletImport: ViewModifier {
    @Environment(GalleryStore.self) private var store
    @EnvironmentObject private var work: UploadModel
    @State private var pending = [DroppedMedia]()
    @State private var targeted = false
    @State private var confirm = false
    @State private var saving = false
    let album: AlbumLink?
    let actions: GalleryActions
    private var destination: AlbumLink? { album?.editable == true ? album : nil }

    @ViewBuilder func body(content: Content) -> some View {
        if UIDevice.current.userInterfaceIdiom == .pad {
            content.dropDestination(for: DroppedMedia.self) { items, _ in
                guard !items.isEmpty, !saving, !actions.busy, !confirm else { return false }
                pending = items
                confirm = true
                return true
            } isTargeted: { targeted = $0 }
            .overlay {
                if targeted {
                    Label("松开后确认导入", systemImage: "square.and.arrow.down")
                        .font(.headline).padding().background(.regularMaterial, in: Capsule()).allowsHitTesting(false)
                }
                if saving { ProgressView("正在导入").padding().background(.regularMaterial, in: .rect(cornerRadius: 16)) }
            }
            .alert("导入 \(pending.count) 个文件到系统相册？", isPresented: $confirm) {
                Button("导入") { save(pending, to: destination) }
                Button("取消", role: .cancel) { pending = [] }
            } message: {
                Text((destination.map { "同时加入「\($0.title)」。" } ?? "") + "照片和视频按独立文件保存，可能产生重复项。")
            }
        } else { content }
    }

    private func save(_ files: [DroppedMedia], to link: AlbumLink?) {
        saving = true
        Task {
            defer { saving = false; pending = [] }
            do {
                for file in files { try await file.validate() }
                let permission = await PHPhotoLibrary.requestAuthorization(for: link == nil ? .addOnly : .readWrite)
                guard permission == .authorized || permission == .limited else { throw TransferError.permission }
                let existing = link?.localID.flatMap { PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [$0], options: nil).firstObject }
                if link != nil && existing == nil { throw TransferError.unavailable }
                try await PHPhotoLibrary.shared().performChanges {
                    let album = existing.flatMap { PHAssetCollectionChangeRequest(for: $0) }
                    for file in files {
                        let request = PHAssetCreationRequest.forAsset()
                        request.addResource(with: file.movie ? .video : .photo, fileURL: file.url, options: nil)
                        if let photo = request.placeholderForCreatedAsset { album?.addAssets([photo] as NSArray) }
                    }
                }
                actions.toast = GalleryToast("已导入 \(files.count) 项")
                store.scheduleRefresh(work: work)
            } catch { actions.message = "导入失败，\(error.localizedDescription)" }
        }
    }
}

private struct BatchHandle: UIViewRepresentable {
    let batch: ShareBatch
    final class Coordinator: NSObject, UIDragInteractionDelegate {
        let batch: ShareBatch
        init(_ batch: ShareBatch) { self.batch = batch }
        func dragInteraction(_ interaction: UIDragInteraction, itemsForBeginning session: UIDragSession) -> [UIDragItem] {
            batch.files.map { url in
                let type = UTType(filenameExtension: url.pathExtension) ?? .data
                let provider = NSItemProvider()
                provider.registerFileRepresentation(forTypeIdentifier: type.identifier, fileOptions: [], visibility: .all) { [lease = batch.lease] completion in
                    withExtendedLifetime(lease) { completion(url, false, nil) }
                    return nil
                }
                provider.suggestedName = url.lastPathComponent
                return UIDragItem(itemProvider: provider)
            }
        }
    }
    func makeCoordinator() -> Coordinator { Coordinator(batch) }
    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.addInteraction(UIDragInteraction(delegate: context.coordinator))
        view.isAccessibilityElement = true
        view.accessibilityLabel = "拖动导出 \(batch.files.count) 个文件"
        return view
    }
    func updateUIView(_ view: UIView, context: Context) {}
}

struct BatchExportSheet: View {
    @Environment(\.dismiss) private var dismiss
    let batch: ShareBatch
    var body: some View {
        NavigationStack {
            VStack(spacing: 20) {
                Label("拖动导出 \(batch.files.count) 个文件", systemImage: "square.and.arrow.up.on.square")
                    .font(.title2.bold()).padding(38).background(.teal.opacity(0.15), in: .rect(cornerRadius: 22))
                    .overlay { BatchHandle(batch: batch) }
                Text("把上面的区域拖到其他应用。已移除位置，实况照片导出为静态图片。")
                    .font(.callout).foregroundStyle(.secondary)
            }.padding().navigationTitle("导出副本").navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("完成") { dismiss() } }
        }.presentationDetents([.medium, .large])
    }
}

struct TabletInspector<Wall: View, Inspector: View>: View {
    let visible: Bool
    @Binding var fits: Bool
    @ViewBuilder var wall: (CGSize) -> Wall
    @ViewBuilder var inspector: () -> Inspector
    @AppStorage("gallery.inspectorWidth") private var preferred = 276.0
    @GestureState private var offset = 0.0
    @Environment(\.layoutDirection) private var direction
    var body: some View {
        GeometryReader { geo in
            let maximum = max(202, min(430, geo.size.width - 288))
            let minimum = min(maximum, 232)
            let start = min(maximum, max(minimum, preferred))
            let width = min(maximum, max(minimum, start + offset))
            let showing = visible && geo.size.width >= 490
            let wallSize = CGSize(width: max(1, geo.size.width - (showing ? width + 12 : 0)), height: geo.size.height)
            HStack(spacing: 0) {
                wall(wallSize).frame(width: wallSize.width)
                if showing {
                    ZStack {
                        Divider()
                        Capsule().fill(Color.secondary.opacity(0.72)).frame(width: 4, height: 42)
                    }.frame(width: 12).contentShape(Rectangle())
                        .gesture(DragGesture(minimumDistance: 2, coordinateSpace: .global)
                            .updating($offset) { value, offset, _ in
                                offset = value.translation.width * (direction == .leftToRight ? -1 : 1)
                            }.onEnded { value in
                                let drag = value.translation.width * (direction == .leftToRight ? -1 : 1)
                                preferred = min(maximum, max(minimum, start + drag))
                            })
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel("信息栏宽度").accessibilityValue("\(Int(width)) 点")
                        .accessibilityAdjustableAction { action in
                            preferred = min(maximum, max(minimum, start + (action == .increment ? 24 : -24)))
                        }
                    inspector().frame(width: width).clipped()
                }
            }.onChange(of: geo.size.width >= 490, initial: true) { _, value in fits = value }
        }
    }
}
