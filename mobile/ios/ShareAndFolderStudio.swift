import Photos
import SwiftUI

enum ShareTarget: Identifiable {
    case selection([Int], title: String)
    case album(id: Int, title: String)
    case folder(libraryId: Int, path: String, title: String)

    var id: String {
        switch self {
        case .selection(let ids, _): "sel-\(ids.count)-\(ids.first ?? 0)"
        case .album(let id, _): "alb-\(id)"
        case .folder(let lib, let path, _): "fld-\(lib)-\(path)"
        }
    }

    var defaultTitle: String {
        switch self {
        case .selection(_, let title), .album(_, let title), .folder(_, _, let title): title
        }
    }
}

struct CreateShareLinkSheet: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let target: ShareTarget

    @State private var title: String
    @State private var passcode = ""
    @State private var expiryHours = 168 // 7 days default, 0 = never
    @State private var allowDownload = true
    @State private var stripExif = true
    @State private var busy = false
    @State private var issue: String?
    @State private var created: PublicShareRecord?
    @State private var copied = false

    private let expiryChoices: [(String, Int)] = [
        ("永不过期", 0), ("24 小时", 24), ("7 天", 168), ("30 天", 720)
    ]

    init(target: ShareTarget) {
        self.target = target
        _title = State(initialValue: target.defaultTitle)
    }

    var body: some View {
        NavigationStack {
            Form {
                if let created, let origin = store.api?.session.origin {
                    let url = created.resolvedURL(origin: origin)
                    Section {
                        Label("分享链接已创建", systemImage: "checkmark.circle.fill")
                            .foregroundStyle(.green).font(.headline)
                        Text(url.absoluteString)
                            .font(.footnote.monospaced())
                            .textSelection(.enabled)
                        HStack(spacing: 12) {
                            Button {
                                UIPasteboard.general.string = url.absoluteString
                                copied = true
                            } label: {
                                Label(copied ? "已复制" : "复制链接", systemImage: copied ? "checkmark" : "doc.on.doc")
                                    .frame(maxWidth: .infinity)
                            }.buttonStyle(.borderedProminent)
                            ShareLink(item: url, subject: Text(created.title)) {
                                Label("发送", systemImage: "square.and.arrow.up")
                                    .frame(maxWidth: .infinity)
                            }.buttonStyle(.bordered)
                        }
                    } footer: {
                        Text("包含 \(created.itemCount) 项\(created.hasPasscode ? " · 已设访问口令" : "")。")
                    }
                } else {
                    Section("链接设置") {
                        TextField("分享标题", text: $title)
                        SecureField("访问口令（可选）", text: $passcode)
                            .textInputAutocapitalization(.never)
                        Picker("有效期", selection: $expiryHours) {
                            ForEach(expiryChoices, id: \.1) { Text($0.0).tag($0.1) }
                        }
                        Toggle("允许访客下载原件", isOn: $allowDownload)
                        Toggle("移除拍摄位置与 EXIF", isOn: $stripExif)
                    }
                    if let issue { Text(issue).foregroundStyle(.red).font(.footnote) }
                    if busy { ProgressView("正在生成分享链接…") }
                }
            }
            .navigationTitle("创建分享链接").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(created == nil ? "取消" : "完成") { dismiss() }.disabled(busy)
                }
                if created == nil {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("创建") { Task { await create() } }
                            .disabled(busy || store.api == nil || store.offline)
                    }
                }
            }
            .interactiveDismissDisabled(busy)
        }
    }

    private func create() async {
        guard let api = store.api, !store.offline else { issue = "当前未连接 NAS。"; return }
        busy = true; issue = nil
        defer { busy = false }
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanCode = passcode.trimmingCharacters(in: .whitespacesAndNewlines)
        var payload: CreateSharePayload
        switch target {
        case .selection(let ids, _):
            payload = CreateSharePayload(
                title: cleanTitle.isEmpty ? "精选照片" : cleanTitle,
                shareType: "selection",
                mediaIds: ids,
                passcode: cleanCode.isEmpty ? nil : cleanCode,
                allowDownload: allowDownload,
                stripExif: stripExif,
                expiresInHours: expiryHours == 0 ? nil : expiryHours
            )
        case .album(let id, _):
            payload = CreateSharePayload(
                title: cleanTitle.isEmpty ? "共享相册" : cleanTitle,
                shareType: "album",
                albumId: id,
                passcode: cleanCode.isEmpty ? nil : cleanCode,
                allowDownload: allowDownload,
                stripExif: stripExif,
                expiresInHours: expiryHours == 0 ? nil : expiryHours
            )
        case .folder(let lib, let path, _):
            payload = CreateSharePayload(
                title: cleanTitle.isEmpty ? "共享目录" : cleanTitle,
                shareType: "folder",
                libraryId: lib,
                folderPath: path,
                passcode: cleanCode.isEmpty ? nil : cleanCode,
                allowDownload: allowDownload,
                stripExif: stripExif,
                expiresInHours: expiryHours == 0 ? nil : expiryHours
            )
        }
        do {
            created = try await api.createShare(payload)
        } catch {
            issue = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }
}

struct SharesManagerView: View {
    @Environment(GalleryStore.self) private var store
    @State private var shares = [PublicShareRecord]()
    @State private var loading = true
    @State private var issue: String?
    @State private var toast: String?

    var body: some View {
        List {
            if loading {
                ProgressView("正在加载分享链接…")
            } else if let issue {
                Text(issue).foregroundStyle(.red)
                Button("重试") { Task { await reload() } }
            } else if shares.isEmpty {
                ContentUnavailableView("暂无公开分享链接", systemImage: "link",
                    description: Text("可在相册长按菜单、大图工具或多选栏里为 NAS 照片生成外链。"))
            } else {
                ForEach(shares) { share in
                    shareRow(share)
                }
            }
        }
        .navigationTitle("分享链接管理")
        .refreshable { await reload() }
        .task { await reload() }
        .galleryToast($toast)
    }

    @ViewBuilder private func shareRow(_ share: PublicShareRecord) -> some View {
        let origin = store.api?.session.origin
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(share.title).font(.headline)
                Spacer()
                Text("\(share.itemCount) 项").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
            HStack(spacing: 8) {
                Label(share.shareType == "album" ? "相册" : share.shareType == "folder" ? "目录" : "选片",
                      systemImage: share.shareType == "folder" ? "folder" : "photo.stack")
                if share.hasPasscode { Label("口令保护", systemImage: "lock") }
                if let exp = share.expiresAt {
                    Label("到期 " + String(exp.prefix(10)), systemImage: "clock")
                } else {
                    Label("长期有效", systemImage: "infinity")
                }
            }
            .font(.caption).foregroundStyle(.secondary)
            if let origin {
                let url = share.resolvedURL(origin: origin)
                HStack(spacing: 12) {
                    Button("复制链接", systemImage: "doc.on.doc") {
                        UIPasteboard.general.string = url.absoluteString
                        toast = "已复制分享链接"
                    }.buttonStyle(.bordered).controlSize(.small)
                    ShareLink(item: url, subject: Text(share.title)) {
                        Label("分享", systemImage: "square.and.arrow.up")
                    }.buttonStyle(.bordered).controlSize(.small)
                    Spacer()
                }.padding(.top, 2)
            }
        }
        .padding(.vertical, 3)
        .swipeActions(edge: .trailing) {
            Button("撤销", role: .destructive) { Task { await revoke(share) } }
        }
    }

    private func reload() async {
        guard let api = store.api, !store.offline else { loading = false; return }
        loading = true; issue = nil
        defer { loading = false }
        do { shares = try await api.listShares() }
        catch { issue = error.localizedDescription; await store.handle(error, scope: api.session.scope) }
    }

    private func revoke(_ share: PublicShareRecord) async {
        guard let api = store.api else { return }
        do {
            try await api.deleteShare(id: share.id)
            shares.removeAll { $0.id == share.id }
            toast = "已撤销「\(share.title)」"
        } catch {
            issue = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }
}

struct FolderUnlockSheet: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let folder: AlbumLink
    let onUnlocked: () -> Void

    @State private var passcode = ""
    @State private var busy = false
    @State private var issue: String?
    @State private var promptHint: String?

    private var libraryId: Int { Int(folder.filter["libraryId"] ?? "") ?? 0 }
    private var folderPath: String { folder.filter["folderPath"] ?? "" }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Label(folder.title, systemImage: "lock.fill").font(.headline)
                    SecureField("输入文件夹密码", text: $passcode)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .onSubmit { Task { await unlock() } }
                } header: {
                    Text("解锁 NAS 隐私文件夹")
                } footer: {
                    Text(promptHint ?? "解锁状态仅保存在当前内存会话中，退到后台或退出账号会自动重新锁定，且缩略图不会写入本机缓存。")
                }
                if let issue { Text(issue).foregroundStyle(.red).font(.footnote) }
                if busy { ProgressView("正在验证密码…") }
            }
            .navigationTitle("解锁目录").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("解锁") { Task { await unlock() } }
                        .disabled(passcode.isEmpty || busy || libraryId <= 0)
                }
            }
            .interactiveDismissDisabled(busy)
        }
    }

    private func unlock() async {
        guard let api = store.api, !store.offline, libraryId > 0 else { issue = "未连接到 NAS。"; return }
        busy = true; issue = nil
        defer { busy = false }
        let secret = passcode
        passcode = ""
        do {
            let result = try await api.unlockFolder(libraryId: libraryId, folderPath: folderPath, passcode: secret)
            store.applyFolderUnlockCookie(result.unlockCookie)
            await store.refreshRemote()
            if result.unlocked {
                onUnlocked()
                dismiss()
            } else if let next = result.nextLockedPath {
                promptHint = "外层目录已解锁，请继续输入内层目录「\(next.isEmpty ? folder.title : next)」的密码。"
            }
        } catch {
            issue = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }
}

struct FolderManageSheet: View {
    enum Mode { case createSubfolder, rename }
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let folder: AlbumLink
    let mode: Mode
    let onDone: (String) -> Void

    @State private var name: String
    @State private var busy = false
    @State private var issue: String?

    private var libraryId: Int { Int(folder.filter["libraryId"] ?? "") ?? 0 }
    private var folderPath: String { folder.filter["folderPath"] ?? "" }

    init(folder: AlbumLink, mode: Mode, onDone: @escaping (String) -> Void) {
        self.folder = folder
        self.mode = mode
        self.onDone = onDone
        _name = State(initialValue: mode == .rename ? folder.title : "")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField(mode == .rename ? "新文件夹名称" : "子文件夹名称", text: $name)
                } footer: {
                    Text(mode == .rename
                         ? "将重命名 NAS 磁盘目录「\(folderPath)」并自动更新索引。"
                         : "将在「\(folder.title)」下新建真实文件夹。")
                }
                if let issue { Text(issue).foregroundStyle(.red).font(.footnote) }
                if busy { ProgressView("正在更新 NAS 目录…") }
            }
            .navigationTitle(mode == .rename ? "重命名文件夹" : "新建子文件夹")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await save() } }
                        .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy || libraryId <= 0)
                }
            }
            .interactiveDismissDisabled(busy)
        }
    }

    private func save() async {
        let clean = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, let api = store.api, !store.offline, libraryId > 0 else { return }
        busy = true; issue = nil
        defer { busy = false }
        do {
            if mode == .rename {
                if let rotatedCookie = try await api.renameFolder(libraryId: libraryId, folderPath: folderPath, newName: clean) {
                    store.applyFolderUnlockCookie(rotatedCookie.isEmpty ? nil : rotatedCookie)
                }
            } else {
                try await api.createFolder(libraryId: libraryId, parentPath: folderPath, name: clean)
            }
            await store.refreshRemote()
            onDone(mode == .rename ? "已重命名为「\(clean)」" : "已新建文件夹「\(clean)」")
            dismiss()
        } catch {
            issue = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }
}

struct MoveToFolderSheet: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let items: [GalleryItem]
    let onDone: (String) -> Void

    @State private var copyMode = false
    @State private var selectedFolderID = ""
    @State private var busy = false
    @State private var issue: String?

    private var remoteIDs: [Int] { items.compactMap { $0.remote?.id } }
    private var destinations: [AlbumLink] { store.folders.filter { !$0.locked } }

    var body: some View {
        NavigationStack {
            Form {
                if remoteIDs.isEmpty || store.api == nil || store.offline {
                    ContentUnavailableView("仅支持在线 NAS 照片", systemImage: "folder.badge.questionmark",
                        description: Text("请先选择已入库 NAS 的照片或视频。"))
                } else {
                    Section {
                        Picker("操作方式", selection: $copyMode) {
                            Text("移动文件").tag(false)
                            Text("复制副本").tag(true)
                        }.pickerStyle(.segmented)
                    } footer: {
                        Text("将对 \(remoteIDs.count) 项 NAS 照片执行磁盘目录\(copyMode ? "复制" : "移动")。")
                    }
                    Section("目标目录") {
                        ForEach(destinations) { link in
                            Button {
                                selectedFolderID = link.id
                            } label: {
                                HStack {
                                    Label(link.title, systemImage: link.symbol)
                                        .padding(.leading, CGFloat(min(link.depth, 5)) * 12)
                                        .foregroundStyle(.primary)
                                    Spacer()
                                    if selectedFolderID == link.id {
                                        Image(systemName: "checkmark").foregroundStyle(.tint)
                                    }
                                }
                            }
                        }
                    }
                    if let issue { Text(issue).foregroundStyle(.red).font(.footnote) }
                    if busy { ProgressView(copyMode ? "正在复制文件…" : "正在移动文件…") }
                }
            }
            .navigationTitle("整理到 NAS 文件夹").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button(copyMode ? "复制" : "移动") { Task { await apply() } }
                        .disabled(selectedFolderID.isEmpty || remoteIDs.isEmpty || busy)
                }
            }
            .interactiveDismissDisabled(busy)
        }
    }

    private func apply() async {
        guard let target = destinations.first(where: { $0.id == selectedFolderID }),
              let lib = Int(target.filter["libraryId"] ?? ""),
              let api = store.api, !store.offline else { return }
        let path = target.filter["folderPath"] ?? ""
        busy = true; issue = nil
        defer { busy = false }
        do {
            try await api.moveMediaToFolder(mediaIds: remoteIDs, targetLibraryId: lib, targetFolderPath: path, copy: copyMode)
            await store.refreshRemote()
            onDone("已\(copyMode ? "复制" : "移动") \(remoteIDs.count) 项到「\(target.title)」")
            dismiss()
        } catch {
            issue = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }
}

@MainActor
enum AlbumMembershipActions {
    static func canRemoveFrom(_ album: AlbumLink?) -> Bool {
        guard let album, !album.locked, album.members == nil else { return false }
        return album.editable || album.filter["albumId"] != nil
    }

    static func remove(_ items: [GalleryItem], from album: AlbumLink, store: GalleryStore) async throws {
        if let albumId = album.filter["albumId"] {
            guard let api = store.api, !store.offline else { throw TransferError.unavailable }
            let ids = items.compactMap { $0.remote?.id }
            guard !ids.isEmpty else { return }
            try await api.removeFromAlbum(albumId: albumId, mediaIds: ids)
            await store.refreshRemote()
        } else if let localID = album.localID, album.editable {
            guard let collection = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [localID], options: nil).firstObject else {
                throw TransferError.permission
            }
            let ids = items.compactMap { $0.local?.id }
            guard !ids.isEmpty else { return }
            let assets = PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil)
            try await PHPhotoLibrary.shared().performChanges {
                PHAssetCollectionChangeRequest(for: collection)?.removeAssets(assets)
            }
            store.scheduleRefresh(work: TransferAutomation.shared.work)
        }
    }

    static func deleteAlbum(_ album: AlbumLink, store: GalleryStore) async throws {
        if let albumId = album.filter["albumId"] {
            guard let api = store.api, !store.offline else { throw TransferError.unavailable }
            try await api.deleteAlbum(albumId: albumId)
            await store.refreshRemote()
        } else if let localID = album.localID, album.editable {
            guard let collection = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [localID], options: nil).firstObject else {
                throw TransferError.permission
            }
            try await PHPhotoLibrary.shared().performChanges {
                PHAssetCollectionChangeRequest.deleteAssetCollections([collection] as NSArray)
            }
            store.scheduleRefresh(work: TransferAutomation.shared.work)
        }
    }
}
