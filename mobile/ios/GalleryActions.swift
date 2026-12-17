import SwiftUI
import Photos

final class ShareBatch: Identifiable {
    let directory: URL
    var files = [URL]()
    init() throws { directory = try mediaDirectory() }
    deinit { try? FileManager.default.removeItem(at: directory) }
}

struct SharePanel: UIViewControllerRepresentable {
    let batch: ShareBatch
    func makeUIViewController(context: Context) -> UIActivityViewController {
        let controller = UIActivityViewController(activityItems: batch.files, applicationActivities: nil)
        controller.completionWithItemsHandler = { [batch] _, _, _, _ in _ = batch.files.count }
        return controller
    }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

@MainActor @Observable
final class GalleryActions {
    var toast: String?
    var message: String?
    var busy = false
    var favorites = [String: Bool]()
    fileprivate var batch: ShareBatch?
    fileprivate var dragging: ShareBatch?
    func dragCopies(_ items: [GalleryItem], store: GalleryStore) {
        export(items, store: store, style: .current, drag: true)
    }
    fileprivate var pending: [GalleryItem] = []
    fileprivate var job: Task<Void, Never>?

    fileprivate var offlineInfo: OfflineShareInfo?

    func share(_ items: [GalleryItem], store: GalleryStore) {
        guard !busy, !items.isEmpty else { return }
        offlineInfo = nil
        guard store.offline, let session = store.api?.session else { pending = items; return }
        let remote = items.compactMap { $0.local == nil ? $0.remote : nil }
        guard !remote.isEmpty else { pending = items; return }
        busy = true
        job = Task {
            defer { busy = false; job = nil }
            let info = await OfflineFiles.shared.shareInfo(remote, session: session)
            guard !Task.isCancelled, store.offline, store.visibleScope == session.scope else { return }
            offlineInfo = info
            pending = items
        }
    }

    fileprivate func export(_ items: [GalleryItem], store: GalleryStore, style:ShareStyle, drag: Bool = false) {
        guard !items.isEmpty, !busy else { return }
        let api = store.api
        let offline = store.offline
        let needsNAS = items.contains { $0.local == nil && $0.remote != nil }
        if offline && needsNAS && style == .original {
            guard case .saved = offlineInfo else { message = OfflineShareInfo.unavailable.notice; return }
        }
        busy = true
        job = Task {
            defer { busy = false; job = nil }
            do {
                let result = try ShareBatch()
                for (offset, item) in items.enumerated() {
                    try Task.checkCancellation()
                    guard store.visibleScope == api?.session.scope else { throw GalleryError.expired }
                    guard !needsNAS || store.offline == offline else { throw GalleryError.mismatch }
                    let directory = result.directory.appending(path: "\(offset + 1)")
                    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
                    if style != .original {
                        let compact = style == .compact
                        let url = directory.appending(path:"Lumina-\(offset + 1)." + (item.video ? "mp4" : "jpg"))
                        if item.video { try await PictureSource.movie(item,store:store,compact:compact,url:url) }
                        else {
                            let image = try await PictureSource.read(item,store:store,original:false)
                            let edit = Adjustments.read(Adjustments.key(item,store.visibleScope))
                            try await PictureRenderer.shared.jpeg(image,edit:edit,compact:compact,url:url)
                        }
                        result.files.append(url)
                    } else if let local = item.local {
                        guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [local.id], options: nil).firstObject else { throw TransferError.permission }
                        let resources = PHAssetResource.assetResources(for: asset)
                        let types: [PHAssetResourceType] = local.live ? [.photo, .pairedVideo] : [local.video ? .video : .photo]
                        for type in types {
                            guard let resource = resources.first(where: { $0.type == type }) else { throw TransferError.unsupported }
                            let name = (UploadModel.resourceFilename(resource) as NSString).lastPathComponent
                            let dest = directory.appending(path: name)
                            let options = PHAssetResourceRequestOptions()
                            options.isNetworkAccessAllowed = false
                            _ = try await ResourceStream().read(resource, options: options, destination: dest, role: "share", filename: name)
                            result.files.append(dest)
                        }
                    } else if let selected = item.remote, let api {
                        let remote = try await OfflineFiles.shared.exportVersion(selected, api: api, offline: offline)
                        guard store.visibleScope == api.session.scope else { throw GalleryError.expired }
                        for motion in remote.hasLivePhoto ? [false, true] : [false] {
                            try Task.checkCancellation()
                            let url: URL
                            if let copy = try await OfflineFiles.shared.export(remote, session: api.session, motion: motion, directory: directory) {
                                url = copy
                            } else {
                                guard !offline else { throw TransferError.unavailable }
                                url = try await api.original(remote, motion: motion, directory: directory)
                            }
                            let name = "\(offset + 1)" + (motion ? "-live." : ".") + url.pathExtension
                            let target = directory.appending(path: name)
                            try FileManager.default.moveItem(at: url, to: target)
                            result.files.append(target)
                        }
                    } else { throw TransferError.unavailable }
                }
                try Task.checkCancellation()
                guard store.visibleScope == api?.session.scope else { return }
                guard !needsNAS || store.offline == offline else { throw GalleryError.mismatch }
                if drag { dragging = result } else { batch = result }
            } catch {
                if !Task.isCancelled { message = "原件准备失败，未分享任何文件。\n" + error.localizedDescription }
                if let api { await store.handle(error, scope: api.session.scope) }
            }
        }
    }

    func download(_ items: [GalleryItem], store: GalleryStore) {
        guard !busy, store.api != nil else { return }
        let photos = items.filter { $0.local == nil }.compactMap(\.remote)
        Task {
            do {
                try await store.downloads.add(photos)
                toast = "已加入下载任务 \(photos.count) 项"
            } catch { message = error.localizedDescription }
        }
    }

    func favorite(_ items: [GalleryItem], value: Bool, store: GalleryStore, work: UploadModel, nas: Bool = false, both: Bool = false) {
        guard !busy, !items.isEmpty else { return }
        let api = store.api
        busy = true
        job = Task {
            defer { busy = false; job = nil }
            var completed = 0
            var changedNAS = false
            do {
                let localIDs = nas && !both ? [] : items.compactMap { $0.local?.id }
                if !localIDs.isEmpty {
                    let assets = PHAsset.fetchAssets(withLocalIdentifiers: localIDs, options: nil)
                    guard assets.count == localIDs.count else { throw TransferError.permission }
                    try await PHPhotoLibrary.shared().performChanges {
                        assets.enumerateObjects { asset, _, _ in PHAssetChangeRequest(for: asset).isFavorite = value }
                    }
                    completed += localIDs.count
                    for id in localIDs { favorites["p:" + id] = value }
                    store.scheduleRefresh(work: work)
                }
                for item in items where both || nas || item.local == nil {
                    guard let remote = item.remote else { continue }
                    try Task.checkCancellation()
                    if both && (api == nil || store.offline) { continue }
                    guard let api, !store.offline, store.visibleScope == api.session.scope else {
                        throw TransferError.unavailable
                    }
                    try await api.favorite(remote.id, value: value)
                    guard store.visibleScope == api.session.scope else { throw CancellationError() }
                    store.sync.changedFavorite(remote.id, value: value, scope: api.session.scope)
                    changedNAS = true
                    if !both || item.local == nil { completed += 1 }
                    favorites["n:\(remote.id)"] = value
                }
                if items.count > 1 { toast = "已更新 \(completed) 项收藏" }
            } catch {
                if !Task.isCancelled { message = "已更新 \(completed) / \(items.count) 项。\n" + error.localizedDescription }
                if let api { await store.handle(error, scope: api.session.scope) }
            }
            if changedNAS, store.visibleScope == api?.session.scope { await store.refreshRemote() }
        }
    }
}

private struct GalleryPresentation: ViewModifier {
    @Environment(GalleryStore.self) private var store
    @Bindable var actions: GalleryActions
    @State private var confirming = false

    func body(content: Content) -> some View {
        content
            .galleryToast($actions.toast)
            .sheet(item: $actions.dragging) { BatchExportSheet(batch: $0) }
            .sheet(item: $actions.batch) { SharePanel(batch: $0) }
            .onChange(of: actions.pending.count) { _, n in confirming = n > 0 }
            .confirmationDialog("分享 \(actions.pending.count) 项", isPresented: $confirming, titleVisibility: .visible) {
                Button("当前效果 · 移除位置") { actions.export(actions.pending, store:store, style:.current); actions.pending = [] }
                Button("压缩副本 · 移除位置") { actions.export(actions.pending, store:store, style:.compact); actions.pending = [] }
                if actions.offlineInfo != .unavailable {
                    Button(actions.offlineInfo == nil ? "分享未编辑原件" : "分享原件（NAS 使用离线版本）") {
                        actions.export(actions.pending, store: store, style: .original)
                        actions.pending = []
                    }
                }
                Button("取消", role: .cancel) { actions.pending = [] }
            } message: {
                let source = actions.offlineInfo?.notice ?? (store.offline ? "" : "NAS 原件将临时下载。")
                Text("副本以 JPEG 或 MP4 分享，实况只保留静态画面。原件可能含位置与编辑前的内容，实况会分为图片和视频。\(source)")
            }
            .onChange(of: store.offline) { _, _ in confirming = false; actions.pending = [] }
            .onChange(of: store.visibleScope) { _, _ in confirming = false; actions.pending = [] }
            .onChange(of: confirming) { _, shown in if !shown { actions.pending = [] } }
            .alert("相册", isPresented: Binding(get: { actions.message != nil }, set: { if !$0 { actions.message = nil } })) {
                Button("好") { actions.message = nil }
            } message: { Text(actions.message ?? "") }
            .onDisappear { if actions.batch == nil { actions.job?.cancel() } }
            .onChange(of: store.status) { _, _ in actions.job?.cancel(); actions.batch = nil; actions.dragging = nil; actions.pending = [] }
    }
}

extension View {
    func galleryPresentation(_ actions: GalleryActions) -> some View {
        modifier(GalleryPresentation(actions: actions))
    }
}
