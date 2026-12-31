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
                        SecureField("访问口令（可选，至少 8 个字符）", text: $passcode)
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
        let cleanCode = CreateSharePayload.normalizedPasscode(passcode)
        if let error = CreateSharePayload.passcodeError(passcode) { issue = error; return }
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
            let result = try await api.createShare(payload)
            guard api.matchesAccess(store.api) else { return }
            passcode = ""
            created = result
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
        .navigationTitle("公开外链")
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
        do {
            let fresh = try await api.listShares()
            if api.matchesAccess(store.api) { shares = fresh }
        }
        catch { issue = error.localizedDescription; await store.handle(error, scope: api.session.scope) }
    }

    private func revoke(_ share: PublicShareRecord) async {
        guard let api = store.api else { return }
        do {
            try await api.deleteShare(id: share.id)
            guard api.matchesAccess(store.api) else { return }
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
                    SecureField("输入访问口令", text: $passcode)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .onSubmit { Task { await unlock() } }
                } header: {
                    Text("NAS 相册访问锁")
                } footer: {
                    Text("访问锁限制相册内的访问。NAS 磁盘原文件保持原样。")
                    Text(promptHint ?? "解锁仅在当前会话生效。退到后台或退出账号后自动上锁，缩略图不会写入本机缓存。")
                }
                if let issue { Text(issue).foregroundStyle(.red).font(.footnote) }
                if busy { ProgressView("正在验证口令…") }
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
            guard store.applyFolderUnlockCookie(result.unlockCookie, from: api) else { return }
            let applied = store.api
            await store.refreshRemote()
            guard applied?.matchesAccess(store.api) == true else { return }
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
                    guard store.applyFolderUnlockCookie(rotatedCookie.isEmpty ? nil : rotatedCookie, from: api) else { return }
                } else if !api.matchesAccess(store.api) { return }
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
    var organizeMove = false
    let onDone: (String) -> Void

    @State private var copyMode = false
    @State private var selectedFolderID = ""
    @State private var confirm = false
    @State private var attempted = false
    var initialFolder: AlbumLink?
    @State private var busy = false
    @State private var issue: String?

    private var remoteIDs: [Int] { items.compactMap { $0.remote?.id } }
    private var destinations: [AlbumLink] { store.folders.filter { !$0.locked } }
    private var selectedFolder: AlbumLink? { destinations.first { $0.id == selectedFolderID } }
    @State private var owner: UUID?
    @State private var access: UUID?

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
                        if organizeMove && !copyMode { Text("成功移动后同时标为已整理，不随滑卡撤销。") }
                        Text("将对 \(remoteIDs.count) 项 NAS 照片执行磁盘目录\(copyMode ? "复制" : "移动")。")
                    }
                    if let selectedFolder {
                        DropPreview(items: items.filter { $0.remote != nil }, target: selectedFolder, copying: copyMode)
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
            .disabled(busy || attempted)
            .navigationTitle("整理到 NAS 文件夹").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("预览操作") { confirm = true }
                        .disabled(selectedFolder == nil || remoteIDs.isEmpty || busy || attempted || store.api?.session.isReadOnly != false || store.offline)
                }
            }
            .interactiveDismissDisabled(busy)
            .onAppear {
                owner = store.visibleScope
                access = store.api?.unlockEpoch
                if let initialFolder { selectedFolderID = initialFolder.id }
            }
            .onChange(of: store.visibleScope) { _, _ in dismiss() }
            .onChange(of: store.api?.unlockEpoch) { dismiss() }
            .confirmationDialog("确认\(copyMode ? "复制" : "移动") \(remoteIDs.count) 项原件？", isPresented: $confirm, titleVisibility: .visible) {
                Button(copyMode ? "确认复制" : "确认移动", role: copyMode ? nil : .destructive) { Task { await apply() } }
                Button("取消", role: .cancel) {}
            } message: {
                let target = destinations.first { $0.id == selectedFolderID }
                let folder = target?.filter["folderPath"] ?? ""
                Text("目标为「\(folder.isEmpty ? target?.title ?? "" : folder)」。\(copyMode ? "来源文件保留。" : "将改变 NAS 原件的存放目录。")本机照片不受影响。仅本机的 \(items.count - remoteIDs.count) 项将跳过。")
            }
        }
    }

    private func apply() async {
        guard !attempted, !busy, owner == store.visibleScope, let target = selectedFolder,
              let lib = Int(target.filter["libraryId"] ?? ""),
              let api = store.api, access == api.unlockEpoch, !api.session.isReadOnly,
              !api.session.isLocked, !store.offline else { return }
        let path = target.filter["folderPath"] ?? ""
        busy = true; issue = nil
        defer { busy = false }
        let originals = items.compactMap(\.remote), copying = copyMode
        var completed = 0, skipped = 0, organized = 0
        do {
            let current = try await api.complete(GalleryPage(ids: remoteIDs, filter: [:])) { _, _ in }
            guard api.matchesAccess(store.api), !store.offline else { return }
            guard current.count == originals.count, zip(originals, current).allSatisfy({ prior, now in
                !prior.filename.isEmpty && prior.sameMetadata(as: now) && prior.libraryId == now.libraryId &&
                prior.isMissing != true && now.isMissing != true && now.deletedAt == nil &&
                ((prior.sourceVersion != nil && prior.sourceVersion == now.sourceVersion) || (prior.sourceVersion == nil && prior.sameOriginal(as: now)))
            }) else { throw GalleryError.mismatch }
            for offset in stride(from: 0, to: current.count, by: 1024) {
                try Task.checkCancellation()
                guard api.matchesAccess(store.api), !api.session.isLocked, !store.offline else { throw GalleryError.expired }
                guard target.filter == selectedFolder?.filter else { throw GalleryError.mismatch }
                let batch = Array(current.dropFirst(offset).prefix(1024))
                attempted = true
                let result = try await api.moveMediaToFolder(batch, targetLibraryId: lib, targetFolderPath: path,
                    copy: copying, markOrganized: organizeMove)
                guard api.matchesAccess(store.api) else { return }
                if result.organizedCount == result.movedCount { organized += result.movedCount }
                let count = result.movedCount + result.copiedCount
                completed += count; skipped += result.skippedCount
                guard result.errors.isEmpty, count + result.skippedCount == batch.count else { throw GalleryError.mismatch }
            }
            guard api.matchesAccess(store.api) else { return }
            await store.refreshRemote()
            guard api.matchesAccess(store.api) else { return }
            var summary = "已\(copying ? "复制" : "移动") \(completed) 项到「\(target.title)」，跳过 \(skipped) 项"
            if organizeMove && !copying && completed > 0 {
                summary += organized == completed ? "，已标为已整理。" : "。服务未确认整理状态，请刷新核对，无需重复移动。"
            }
            onDone(summary)
            dismiss()
        } catch {
            issue = attempted ? "已确认完成 \(completed) 项，跳过 \(skipped) 项。其余项目请刷新后核对，避免重复操作。\(error.localizedDescription)" : error.localizedDescription
            guard api.matchesAccess(store.api) else { return }
            if attempted { await store.refreshRemote() }
            await store.handle(error, scope: api.session.scope)
        }
    }
}

/// Tags and virtual albums both cascade on the NAS. The server binds the
/// confirmation to the complete subtree, including other members' share links.
struct NASCollectionDeletionSheet: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let request: NASCollectionDeletion
    let onDeleted: @MainActor () async -> Void
    @State private var preview: NASCollectionDeletion.Preview?
    @State private var issue: String?
    @State private var retry = 0
    @State private var confirming = false
    @State private var busy = false

    private var album: Bool { request.kind == .album }
    private var allowed: Bool { !store.offline && request.api.matchesAccess(store.api) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text(request.title).font(.headline)
                    if let space = request.tagSpace { Text(space.label + " #\(request.id)") }
                    Text(request.api.session.displayName).foregroundStyle(.secondary)
                }
                if let preview {
                    Section {
                        if album {
                            LabeledContent("一并删除的子相册", value: String(preview.childCount))
                            LabeledContent("一并删除的分享链接", value: String(preview.shareCount))
                        } else {
                            LabeledContent("一并删除的子标签", value: String(preview.childCount))
                        }
                        LabeledContent("移除关联的项目", value: String(preview.mediaCount))
                    } footer: {
                        Text("包含所有下级和回收站中仍有关联的项目，同一项目只计一次。照片和视频原件会保留。")
                    }
                    Section {
                        Button("继续删除", role: .destructive) { confirming = true }
                            .disabled(busy || !allowed)
                            .accessibilityIdentifier("collection.delete.review")
                    } footer: {
                        if album {
                            Text("相册及所有子相册的分组和分享链接将永久删除，其他成员也会受到影响。")
                        } else if request.tagSpace == .personal {
                            Text("仅永久移除你的个人标签及其子标签。")
                        } else {
                            Text("标签及所有子标签将从关联项目上永久移除，其他成员也会受到影响。")
                        }
                    }
                    if busy { ProgressView("正在删除…") }
                } else if let issue {
                    Text(issue).foregroundStyle(.red)
                    Button("重新核对删除范围") { retry += 1 }.disabled(!allowed)
                } else {
                    ProgressView("正在核对删除范围…")
                }
            }
            .navigationTitle(album ? String(localized: "删除 NAS 相册") : String(localized: "删除 NAS 标签"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.disabled(busy)
                }
            }
            .interactiveDismissDisabled(busy)
            .alert("确认永久删除「\(request.title)」？", isPresented: $confirming, presenting: preview) { scope in
                Button("取消", role: .cancel) {}
                Button("永久删除", role: .destructive) { Task { await apply(scope) } }
                    .disabled(busy || !allowed)
            } message: { scope in
                if album {
                    Text("同时删除 \(scope.childCount) 个子相册和 \(scope.shareCount) 条分享链接，移除与 \(scope.mediaCount) 个项目的关联。原件保留。")
                } else {
                    Text("同时删除 \(scope.childCount) 个子标签，移除与 \(scope.mediaCount) 个项目的关联。原件保留。")
                }
            }
            .task(id: retry) {
                issue = nil
                guard allowed else { dismiss(); return }
                do {
                    let scope = try await request.preview()
                    guard allowed, !Task.isCancelled else { return }
                    preview = scope
                } catch {
                    guard !Task.isCancelled else { return }
                    issue = error.localizedDescription
                    await store.handle(error, scope: request.api.session.scope)
                }
            }
            .onChange(of: allowed) { _, current in if !current && !busy { dismiss() } }
        }
    }

    private func apply(_ scope: NASCollectionDeletion.Preview) async {
        guard allowed, !busy, scope.version == preview?.version else { return }
        busy = true
        defer { busy = false }
        do {
            try await request.delete(scope)
            if allowed { await onDeleted() }
            dismiss()
        } catch {
            preview = nil
            issue = error.localizedDescription
            await store.handle(error, scope: request.api.session.scope)
            if !allowed { dismiss() }
        }
    }
}

@MainActor
enum AlbumMembershipActions {
    enum Removal {
        case nas(GalleryAPI, String, DirectAlbumMembers)
        case local(String, [String])

        var count: Int {
            switch self {
            case .nas(_, _, let members): members.photos.count
            case .local(_, let ids): ids.count
            }
        }
        var skipped: Int {
            if case .nas(_, _, let members) = self { return members.skipped }
            return 0
        }
        var summary: String {
            if skipped > 0 {
                return String(localized: "已移出 \(count) 项，跳过 \(skipped) 个非直接成员。")
            }
            return String(localized: "已移出 \(count) 项")
        }

        @MainActor
        func apply(to store: GalleryStore) async throws {
            switch self {
            case let .nas(api, albumID, members):
                guard api.matchesAccess(store.api), !store.offline else { throw GalleryError.expired }
                let pages = try await api.checkMetadataTargets(members.photos)
                guard api.matchesAccess(store.api), !store.offline else { throw GalleryError.expired }
                try await api.batchAlbum(albumID, mediaIds: members.photos.map(\.id), removing: true, expectedEditPages: pages)
                if api.matchesAccess(store.api) { await store.refreshRemote() }
            case let .local(localID, ids):
                guard let collection = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [localID], options: nil).firstObject else {
                    throw TransferError.permission
                }
                let assets = PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil)
                guard assets.count == ids.count else { throw TransferError.permission }
                try await PHPhotoLibrary.shared().performChanges {
                    PHAssetCollectionChangeRequest(for: collection)?.removeAssets(assets)
                }
                store.scheduleRefresh(work: TransferAutomation.shared.work)
            }
        }
    }

    static func prepareRemoval(_ items: [GalleryItem], from album: AlbumLink, store: GalleryStore) async throws -> Removal {
        guard album.allowsMemberRemoval(writableNAS: true), !items.isEmpty else { throw GalleryError.invalid }
        if let id = album.filter["albumId"] {
            guard let api = store.api, !store.offline else { throw TransferError.unavailable }
            guard !api.session.isReadOnly else { throw GalleryError.access }
            let direct = try await api.selection(["albumId": id, "includeSubAlbums": "0"])
            guard api.matchesAccess(store.api), !store.offline else { throw GalleryError.expired }
            let members = try DirectAlbumMembers(selected: items, direct: direct)
            guard !members.photos.isEmpty else {
                throw NSError(domain: "LuminaAlbum", code: 1, userInfo: [
                    NSLocalizedDescriptionKey: String(localized: "所选照片没有直接加入此相册。请打开所属子相册移出，或刷新后重试。")
                ])
            }
            return .nas(api, id, members)
        }
        let ids = items.compactMap { $0.local?.id }
        guard let localID = album.localID, ids.count == items.count else { throw GalleryError.mismatch }
        return .local(localID, ids)
    }

    static func deleteLocalAlbum(_ album: AlbumLink, store: GalleryStore) async throws {
        guard let localID = album.localID, album.editable, album.filter["albumId"] == nil,
              let collection = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [localID], options: nil).firstObject else {
            throw TransferError.permission
        }
        try await PHPhotoLibrary.shared().performChanges {
            PHAssetCollectionChangeRequest.deleteAssetCollections([collection] as NSArray)
        }
        store.scheduleRefresh(work: TransferAutomation.shared.work)
    }
}
