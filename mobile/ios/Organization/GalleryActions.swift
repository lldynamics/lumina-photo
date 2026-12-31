import SwiftUI
import Photos

final class ShareBatch: Identifiable {
    final class Directory: Sendable {
        let url: URL
        init() throws { url = try mediaDirectory() }
        func remove() { try? FileManager.default.removeItem(at: url) }
        deinit { remove() }
    }
    let lease: Directory
    var directory: URL { lease.url }
    var files = [URL]()
    init() throws { lease = try Directory() }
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
final class FavoriteOutbox {
    private(set) var changes = FavoriteLedger()
    private var flushAgain = false
    private(set) var sending = false
    private(set) var issue: String?
    private var scope: UUID?
    private var flight = UUID()
    private(set) var unreadable = false
    private var sent = [Int: FavoriteChange]()
    private let prefs = UserDefaults.standard
    private static func key(_ scope: UUID) -> String { "gallery.favorite.changes." + scope.uuidString }

    func attach(_ scope: UUID?) {
        flight = UUID()
        sending = false
        flushAgain = false
        unreadable = false
        issue = nil
        sent = [:]
        self.scope = scope
        changes = FavoriteLedger()
        if let scope, let data = prefs.data(forKey: Self.key(scope)) {
            do { changes = try JSONDecoder().decode(FavoriteLedger.self, from: data) }
            catch { unreadable = true; issue = "无法读取待同步收藏，已保留原记录。" }
        }
    }

    func forget(_ scope: UUID) {
        if self.scope == scope { attach(nil) }
        prefs.removeObject(forKey: Self.key(scope))
    }

    private func save(_ next: FavoriteLedger) throws {
        guard let scope else { throw GalleryError.expired }
        guard !unreadable else { throw GalleryError.invalid }
        if next.pending.isEmpty { prefs.removeObject(forKey: Self.key(scope)) }
        else { prefs.set(try JSONEncoder().encode(next), forKey: Self.key(scope)) }
        changes = next
    }

    func queue(_ photos: [RemotePhoto], value: Bool, scope: UUID) throws {
        guard self.scope == scope else { throw GalleryError.expired }
        var next = changes
        next.put(photos, value: value)
        try save(next)
        if sending { flushAgain = true }
    }

    func discard() {
        guard !sending else { return }
        do { try save(FavoriteLedger()); issue = nil }
        catch { issue = error.localizedDescription }
    }

    func clearIssue() {
        guard !sending, !unreadable else { return }
        issue = nil
    }

    func value(_ photo: RemotePhoto, sync: PhotoSync) -> Bool {
        if let desired = changes.desired(photo) { return desired }
        if let value = sync.favoriteIDs?.contains(photo.id) { return value }
        if let mark = sent[photo.id], mark.matches(photo) { return mark.value }
        return photo.isFavorite
    }

    func observed(_ rows: [RemotePhoto]) {
        if sent.isEmpty { return }
        for row in rows where sent[row.id] != nil && sent[row.id]?.value != row.isFavorite { sent[row.id] = nil }
    }

    // Retire only the token acknowledged by the server. A second tap while a
    // request is in flight must remain queued and supersede the old operation.
    func flush(_ store: GalleryStore) async {
        guard let api = store.api, let owner = scope, owner == api.session.scope, !sending,
              !store.offline, !changes.pending.isEmpty, !api.session.isReadOnly, !api.session.isLocked else { return }
        let token = UUID()
        flight = token
        sending = true
        issue = nil
        defer {
            if flight == token {
                sending = false
                if flushAgain {
                    flushAgain = false
                    Task { await self.flush(store) }
                }
            }
        }
        let batch = changes.pending.values.sorted { $0.id < $1.id }
        var lockedOrMissing = 0
        var retiredCount = 0
        var completed = [FavoriteChange]()
        var retired = [FavoriteChange]()
        func active() -> Bool {
            flight == token && store.visibleScope == owner && api.matchesAccess(store.api) &&
            api.session.expires > Date()
        }
        func commit() async throws {
            guard active(), !completed.isEmpty || !retired.isEmpty else { return }
            var next = changes
            var applied = [Int: Bool]()
            for edit in completed {
                next.acknowledge(edit)
                sent[edit.id] = edit
                applied[edit.id] = edit.value
            }
            for edit in retired {
                next.acknowledge(edit)
            }
            try save(next)
            if !completed.isEmpty {
                store.sync.changedFavorites(applied, scope: owner)
                if sent.count > 4096 { sent = Dictionary(uniqueKeysWithValues: completed.map { ($0.id, $0) }) }
                await store.applyFavorites(completed, scope: owner)
                completed.removeAll(keepingCapacity: true)
            }
            retiredCount += retired.count
            retired.removeAll(keepingCapacity: true)
        }
        do {
            for start in stride(from: 0, to: batch.count, by: 128) {
                guard active(), !Task.isCancelled else { break }
                let chunk = batch[start..<min(start + 128, batch.count)]
                let folderVersion = store.foldersLoaded ? store.version : nil
                let fresh = try await api.items(GalleryPage(ids: chunk.map(\.id), filter: [:]))
                let refs = Dictionary(fresh.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
                let hasLockedFolders = store.catalog == nil || !store.foldersLoaded || folderVersion != store.version ||
                    store.folders.contains(where: { $0.locked || $0.unlocked })
                var updates = [(FavoriteChange, RemotePhoto)]()
                for edit in chunk {
                    guard active(), !Task.isCancelled else { break }
                    guard changes.pending[edit.id]?.token == edit.token else { continue }
                    if let photo = refs[edit.id] {
                        guard edit.matches(photo) else {
                            retired.append(edit)
                            continue
                        }
                        if photo.isFavorite == edit.value { completed.append(edit) }
                        else { updates.append((edit, photo)) }
                    } else if !hasLockedFolders {
                        retired.append(edit)
                    } else {
                        lockedOrMissing += 1
                    }
                }
                for desired in [true, false] {
                    guard active(), !Task.isCancelled else { break }
                    let group = updates.filter { $0.0.value == desired && changes.pending[$0.0.id]?.token == $0.0.token }
                    guard !group.isEmpty else { continue }
                    try await api.favorite(group.map(\.1), value: desired)
                    completed.append(contentsOf: group.map(\.0))
                }
                try await commit()
            }
            guard active() else { return }
            var notes = [String]()
            if retiredCount > 0 { notes.append("已自动跳过 \(retiredCount) 项已变更或已删除的原件。") }
            if lockedOrMissing > 0 { notes.append("\(lockedOrMissing) 项暂不可访问（可能位于已锁定隐私文件夹），解锁或检查后可重试。") }
            if !notes.isEmpty { issue = notes.joined(separator: " ") }
        } catch {
            guard active() else { return }
            try? await commit()
            if active(), !Task.isCancelled {
                issue = "NAS 收藏尚未同步。\(error.localizedDescription)"
                await store.handle(error, scope: owner)
            }
        }
    }
}

@MainActor @Observable
final class GalleryActions {
    var toast: GalleryToast?
    var message: String?
    var busy = false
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
                    guard store.visibleScope == api?.session.scope, api?.matchesAccess(store.api) != false,
                          !needsNAS || api?.session.isLocked == false else { throw GalleryError.expired }
                    guard !needsNAS || store.offline == offline else { throw GalleryError.mismatch }
                    let directory = result.directory.appending(path: "\(offset + 1)")
                    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
                    if style != .original {
                        let compact = style == .compact
                        let url = directory.appending(path:"Lumina-\(offset + 1)." + (item.video ? "mp4" : "jpg"))
                        if item.video { try await PictureSource.movie(item,store:store,compact:compact,url:url) }
                        else {
                            let image = try await PictureSource.read(item,store:store,original:false,preferHDR:false)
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
                        guard api.matchesAccess(store.api) else { throw GalleryError.expired }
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
                guard store.visibleScope == api?.session.scope, api?.matchesAccess(store.api) != false,
                      !needsNAS || api?.session.isLocked == false else { return }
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
                try await store.downloads.saveToSystemPhotos(photos)
                toast = GalleryToast("已加入下载任务 \(photos.count) 项", .info)
            } catch { message = error.localizedDescription }
        }
    }

    func favorite(_ items: [GalleryItem], value: Bool, store: GalleryStore, work: UploadModel, nas: Bool = false,
                  both: Bool = false, onRecorded: (() -> Void)? = nil) {
        guard !busy, !items.isEmpty else { return }
        let api = store.api
        busy = true
        job = Task {
            defer { busy = false; job = nil }
            var completed = 0
            do {
                let targets = items.compactMap { row -> RemotePhoto? in
                    guard both || nas || row.local == nil, row.remote?.isMissing != true else { return nil }
                    if both && api?.session.isReadOnly == true && row.local != nil { return nil }
                    return row.remote
                }
                if !targets.isEmpty && api?.session.isReadOnly != false { throw GalleryError.access }
                let localIDs = nas && !both ? [] : items.compactMap { $0.local?.id }
                if !localIDs.isEmpty {
                    let assets = PHAsset.fetchAssets(withLocalIdentifiers: localIDs, options: nil)
                    guard assets.count == localIDs.count else { throw TransferError.permission }
                    try await PHPhotoLibrary.shared().performChanges {
                        assets.enumerateObjects { asset, _, _ in PHAssetChangeRequest(for: asset).isFavorite = value }
                    }
                    completed = localIDs.count
                    for id in localIDs { store.recentLocalFavorites[id] = value }
                    store.scheduleRefresh(work: work)
                }
                if let api, !targets.isEmpty {
                    guard api.matchesAccess(store.api) else { return }
                    try store.favorites.queue(targets, value: value, scope: api.session.scope)
                    await store.favorites.flush(store)
                    guard api.matchesAccess(store.api) else { return }
                    let pending = targets.filter { store.favorites.changes.desired($0) != nil }.count
                    if pending > 0 {
                        message = store.favorites.issue ?? "已记录 \(pending) 项 NAS 收藏更改，联网后自动重试。可在待处理中心查看。"
                    }
                    if items.count > 1 { toast = GalleryToast("本机 \(completed) 项 · NAS \(targets.count - pending) 项已同步", pending > 0 ? .warning : .success) }
                } else if items.count > 1 { toast = GalleryToast("本机已更新 \(completed) 项收藏") }
                if !Task.isCancelled && completed + targets.count > 0 { onRecorded?() }
            } catch {
                if !Task.isCancelled { message = "本机已更新 \(completed) 项。\n" + error.localizedDescription }
                if let api { await store.handle(error, scope: api.session.scope) }
            }
        }
    }
}

private struct GalleryPresentation: ViewModifier {
    @Environment(GalleryStore.self) private var store
    @Bindable var actions: GalleryActions
    @State private var confirming = false

    private func revokePresentation() {
        actions.job?.cancel()
        confirming = false
        actions.pending = []
        actions.offlineInfo = nil
        actions.batch?.lease.remove()
        actions.dragging?.lease.remove()
        actions.batch = nil
        actions.dragging = nil
    }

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
            .onChange(of: store.visibleScope) { revokePresentation() }
            .onChange(of: store.relockID) { revokePresentation() }
            .onChange(of: store.api?.session.isLocked) { _, locked in if locked == true { revokePresentation() } }
            .onChange(of: confirming) { _, shown in if !shown { actions.pending = [] } }
            .alert("相册", isPresented: Binding(get: { actions.message != nil }, set: { if !$0 { actions.message = nil } })) {
                Button("好") { actions.message = nil }
            } message: { Text(actions.message ?? "") }
            .onDisappear { if actions.batch == nil { actions.job?.cancel() } }
            .onChange(of: store.status) { revokePresentation() }
    }
}

extension View {
    func galleryPresentation(_ actions: GalleryActions) -> some View {
        modifier(GalleryPresentation(actions: actions))
    }
}
