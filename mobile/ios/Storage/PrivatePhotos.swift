import AVKit
import CryptoKit
import LocalAuthentication
import os
import PhotosUI
import Security
import SwiftUI
import UniformTypeIdentifiers

private struct SaveEncryptedFile: UIViewControllerRepresentable {
    let file: URL
    let saved: () -> Void

    final class Coordinator: NSObject, UIDocumentPickerDelegate {
        let completed: () -> Void
        init(completed: @escaping () -> Void) { self.completed = completed }
        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
            if !urls.isEmpty { completed() }
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(completed: saved) }
    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        let picker = UIDocumentPickerViewController(forExporting: [file], asCopy: true)
        picker.delegate = context.coordinator
        return picker
    }
    func updateUIViewController(_ controller: UIDocumentPickerViewController, context: Context) {}
}

private struct VaultTransfer: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scene
    let album: VaultAlbum
    let root: URL
    let key: SymmetricKey
    let importing: Bool
    let restored: (VaultAlbum) -> Void
    let saved: (VaultCheckpoint) -> Void
    @State private var checkpoint: VaultCheckpoint?
    @State private var code = ""
    @State private var copied = false
    @State private var picker = false
    @State private var exporting = false
    @State private var file: VaultLease?
    @State private var issue: String?
    @State private var job: Task<Void, Never>?
    @State private var confirmed = false

    var body: some View {
        NavigationStack {
            Form {
                if importing {
                    Section {
                        SecureField("输入或粘贴恢复码", text: $code).textInputAutocapitalization(.never).autocorrectionDisabled()
                        Button("选择加密备份文件") { picker = true }.disabled(code.isEmpty || job != nil)
                    } footer: {
                        Text("选择 Lumina 导出的 .lumina 文件，校验通过后将恢复到一个新相册。现有内容会保留。")
                    }
                } else {
                    Section {
                        Text(code).font(.system(.body, design: .monospaced)).textSelection(.enabled)
                        Button(copied ? "已复制 · 5 分钟后过期" : "复制到本机剪贴板") {
                            UIPasteboard.general.setItems([[UTType.utf8PlainText.identifier: code]],
                                options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(300)])
                            copied = true
                        }
                    } header: { Text("此备份专用的恢复码") } footer: {
                        Text("请将恢复码与备份文件分开保管。恢复码不会存入相册，遗失后无法解密此备份。")
                    }
                    Toggle("我已单独保存恢复码", isOn: $confirmed)
                    Button("导出「\(album.name)」加密备份") { run(nil) }.disabled(!confirmed || job != nil)
                }
                if let issue { Text(issue).foregroundStyle(.red) }
                if job != nil { ProgressView(importing ? "正在验证并恢复…" : "正在分块加密…") }
            }
            .navigationTitle(importing ? "恢复私密相册" : "加密导出")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("关闭") { dismiss() } }
            .onAppear { if !importing && code.isEmpty { code = VaultArchive.recoveryCode() } }
            .fileImporter(isPresented: $picker, allowedContentTypes: [.data]) { result in
                do { run(try result.get()) } catch { issue = error.localizedDescription }
            }
            .sheet(isPresented: $exporting, onDismiss: {
                file = nil
                // End the export session, including this recovery code, even if the picker was cancelled.
                dismiss()
            }) {
                if let file, let checkpoint { SaveEncryptedFile(file: file.url) { saved(checkpoint) } }
            }
            .privacySensitive()
            .overlay { if scene != .active { Color(uiColor: .systemBackground).ignoresSafeArea() } }
            .onDisappear { job?.cancel() }
        }
    }

    private func run(_ input: URL?) {
        guard job == nil else { return }
        issue = nil
        let recovery = code
        job = Task {
            defer { job = nil }
            do {
                if let input {
                    let access = input.startAccessingSecurityScopedResource()
                    defer { if access { input.stopAccessingSecurityScopedResource() } }
                    let task = Task.detached { try VaultArchive.restore(input, code: recovery, into: root, key: key) }
                    let result = try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
                    try Task.checkCancellation()
                    restored(result)
                    dismiss()
                } else {
                    let output = try VaultLease(ext: "lumina")
                    let task = Task.detached { try VaultArchive.export(album, key: key, code: recovery, to: output.url) }
                    checkpoint = try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
                    try Task.checkCancellation()
                    file = output
                    exporting = true
                }
            } catch { if !Task.isCancelled { issue = error.localizedDescription } }
        }
    }
}

struct PrivatePhotos: View {
    static func cleanInterruptedPlayback() {
        _ = VaultLease.cleanOnce
        Task { @MainActor in Vault.clearThumbnailCache() }
    }
    @Environment(\.scenePhase) private var scene
    @Environment(GalleryStore.self) private var store
    @AppStorage("private.spaces") private var savedSpaces = ""
    @State private var space = ""
    @State private var key: SymmetricKey?
    @State private var context: LAContext?
    @State private var albums = [VaultAlbum]()
    @State private var current: VaultAlbum?
    @State private var files = [URL]()
    @State private var picking = [PhotosPickerItem]()
    @State private var retryItems = [PhotosPickerItem]()
    @State private var selected: URL?
    @State private var working = false
    @State private var deleting = false
    @State private var creating = false
    @State private var transfer = false
    @State private var restoring = false
    @State private var checking = false
    @State private var checkpoint: VaultCheckpoint?
    @State private var corruptMarker = false

    private var backupStatus: String {
        if corruptMarker { return "无法读取上次备份记录，请重新导出并体检。" }
        guard let checkpoint else { return "暂无这台设备的导出记录，当前有 \(files.count) 项。" }
        let date = checkpoint.saved.formatted(date: .abbreviated, time: .shortened)
        return "上次导出 \(date) · 新增 \(checkpoint.additions(files)) 项"
    }
    @State private var unreadableAlbums = 0
    @State private var catalogTask: Task<VaultAlbum.Catalog, Error>?
    @State private var title = ""
    @State private var issue: String?
    @State private var session = UUID()
    private var root: URL { Vault.directory(space) }
    private var spaces: [String] { savedSpaces.split(separator: "|").compactMap { UUID(uuidString: String($0))?.uuidString } }

    var body: some View {
        ZStack {
            if let key, let current {
                if let selected {
                    if selected.pathExtension == "clip" { SecureVideo(url: selected, key: key).id(selected) }
                    else { SecureImage(url: selected, key: key, small: false).id(selected) }
                } else {
                    collection(key: key, album: current)
                }
            } else {
                locked
            }
            if scene != .active {
                Color(uiColor: .systemBackground).ignoresSafeArea().overlay {
                    Image(systemName: "lock.fill").font(.largeTitle)
                }
            }
        }
        .privacySensitive()
        .navigationTitle("私密相册").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if key != nil {
                if selected != nil {
                    Button("返回") { selected = nil }
                    Button("删除副本", systemImage: "trash") { deleting = true }
                }
                Button("锁定", systemImage: "lock.fill") { lock() }
            }
        }
        .confirmationDialog("删除此加密副本？不会删除系统原件。", isPresented: $deleting, titleVisibility: .visible) {
            Button("删除副本", role: .destructive) {
                guard let selected, key != nil else { return }
                do {
                    try FileManager.default.removeItem(at: selected)
                    files.removeAll { $0 == selected }
                    self.selected = nil
                } catch { issue = error.localizedDescription }
            }
        }
        .alert("新建私密相册", isPresented: $creating) {
            TextField("相册名", text: $title)
            Button("新建") {
                guard let key else { return }
                do { include(try VaultAlbum.create(title, in: root, key: key)) }
                catch { issue = error.localizedDescription }
            }.disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || title.count > 80)
            Button("取消", role: .cancel) {}
        }
        .alert("私密相册", isPresented: Binding(get: { issue != nil }, set: { if !$0 { issue = nil } })) {
            Button("知道了") { issue = nil }
        } message: { Text(issue ?? "") }
        .sheet(isPresented: $transfer) {
            if let key, let current {
                VaultTransfer(album: current, root: root, key: key, importing: restoring, restored: include) { marker in
                    guard self.key != nil, self.current?.folder == current.folder else { return }
                    do {
                        try marker.record(current, key: key)
                        checkpoint = marker
                        corruptMarker = false
                    } catch {
                        corruptMarker = true
                        issue = "已导出，但未能保存本机备份记录。"
                    }
                }
            }
        }
        .sheet(isPresented: $checking) {
            if key != nil { VaultHealth(saved: backupStatus) }
        }
        .onDisappear { lock() }
        .onChange(of: store.tab) { _, _ in lock() }
        .onChange(of: scene) { _, state in if state == .background { lock() } }
        .task(id: picking) { await add() }
    }

    private var locked: some View {
        ContentUnavailableView {
            Label("私密相册", systemImage: "lock.shield")
        } description: {
            Text("通过本机生物识别查看加密照片与视频。更改面容、指纹或移除设备密码前，请先导出加密备份并单独保管恢复码。")
        } actions: {
            if !spaces.isEmpty {
                Picker("私密空间", selection: $space) {
                    Text("原有空间").tag("")
                    ForEach(spaces.indices, id: \.self) { i in Text("恢复空间 \(i + 1)").tag(spaces[i]) }
                }.disabled(context != nil)
            }
            Button("验证并解锁") { unlock() }.galleryPrimaryAction().disabled(context != nil)
            Button("恢复到当前空间") { unlock(recover: true) }.disabled(context != nil)
            Button("在新空间恢复加密备份") { unlock(recover: true, newSpace: true) }.disabled(context != nil)
        }
    }

    private func collection(key: SymmetricKey, album: VaultAlbum) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Menu {
                        ForEach(albums) { entry in
                            Button(entry.name) { open(entry) }
                        }
                        Button("新建私密相册", systemImage: "plus") { title = ""; creating = true }
                    } label: {
                        HStack {
                            Text(album.name).font(.title2.bold()).lineLimit(1)
                            Image(systemName: "chevron.down.circle.fill")
                        }
                    }.disabled(working)
                    Spacer()
                    Menu {
                        Button("新建私密相册", systemImage: "plus") { title = ""; creating = true }
                        Button("私密备份体检", systemImage: "checkmark.shield") { checking = true }
                        Button("加密导出", systemImage: "lock.doc") { restoring = false; transfer = true }.disabled(files.isEmpty)
                        Button("恢复加密备份", systemImage: "arrow.counterclockwise") { restoring = true; transfer = true }
                    } label: { Image(systemName: "ellipsis.circle").font(.title2).frame(width: 44, height: 44) }
                        .accessibilityLabel("管理私密相册").disabled(working)
                }
                if unreadableAlbums > 0 {
                    Label("\(unreadableAlbums) 个相册的目录无法读取，已保留加密文件。其他相册可正常使用。锁定后可选择在新空间恢复备份。",
                          systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.orange)
                }
                Text("这里保存加密副本。系统相册里的原件仍可被其他应用读取或备份，实况照片只导入静态画面。")
                    .font(.footnote).foregroundStyle(.secondary)
                Button { checking = true } label: {
                    HStack {
                        Image(systemName: "checkmark.shield")
                        VStack(alignment: .leading, spacing: 3) {
                            Text("私密备份体检").font(.subheadline.weight(.semibold))
                            Text(backupStatus).font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        Image(systemName: "chevron.right").font(.caption)
                    }.padding(12).background(.quaternary, in: .rect(cornerRadius: 14))
                }.disabled(working).accessibilityIdentifier("vault.check")
                if retryItems.isEmpty {
                    PhotosPicker(selection: $picking, maxSelectionCount: 20, matching: .any(of: [.images, .videos]),
                                 preferredItemEncoding: .current) {
                        Label("导入照片与视频", systemImage: "plus").frame(maxWidth: .infinity)
                    }.galleryPrimaryAction().disabled(working)
                } else {
                    Button("重试剩余 \(retryItems.count) 项", systemImage: "arrow.clockwise") {
                        picking = retryItems
                        retryItems = []
                    }.galleryPrimaryAction()
                    Button("取消", role: .cancel) { retryItems = [] }
                }
                if working { ProgressView("正在加密…") }
                if files.isEmpty && !working {
                    ContentUnavailableView("此相册为空", systemImage: "lock.rectangle.stack",
                        description: Text("导入后可从右上角菜单导出加密备份。"))
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 96), spacing: 3)], spacing: 3) {
                    ForEach(files, id: \.self) { url in
                        let movie = url.pathExtension == "clip"
                        Button { selected = url } label: {
                            Color.clear.aspectRatio(1, contentMode: .fit).overlay {
                                if movie {
                                    Rectangle().fill(.quaternary).overlay { Label("视频", systemImage: "play.rectangle.fill") }
                                } else { SecureImage(url: url, key: key, small: true) }
                            }.clipped()
                        }.accessibilityLabel(movie ? "播放加密视频" : "查看加密照片")
                    }
                }
            }.padding()
        }
    }

    private func open(_ entry: VaultAlbum) {
        guard let key else { return }
        do {
            files = try entry.files()
            if entry.id != current?.id { retryItems = [] }
            current = entry
            checkpoint = nil
            corruptMarker = false
            do { checkpoint = try VaultCheckpoint.read(entry, key: key) }
            catch { corruptMarker = true }
        } catch { issue = error.localizedDescription }
    }

    private func include(_ entry: VaultAlbum) {
        guard key != nil else { return }
        albums.append(entry)
        open(entry)
    }

    private func add() async {
        guard let key, let current, !picking.isEmpty else { return }
        let token = session
        let selection = picking
        var completed = 0
        working = true
        do {
            for item in selection {
                guard let selected = try await item.loadTransferable(type: PickedFile.self) else { throw TransferError.unavailable }
                defer { selected.lease.close() }
                try Task.checkCancellation()
                guard session == token else { return }
                if !selected.movie {
                    let bytes = try selected.lease.url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                    guard bytes <= 256 * VaultArchive.chunk,
                          CGImageSourceCreateWithURL(selected.lease.url as CFURL, nil) != nil else { throw TransferError.unsupported }
                }
                let task = Task.detached { try VaultArchive.add(file: selected.lease.url, movie: selected.movie, to: current, key: key) }
                try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
                completed += 1
            }
        } catch {
            if session == token {
                retryItems = Array(selection.dropFirst(completed))
                issue = String(localized: "已导入 \(completed) / \(selection.count) 项：\(error.localizedDescription)")
            }
        }
        if session == token { open(current); working = false; picking = [] }
    }

    private func unlock(recover: Bool = false, newSpace: Bool = false) {
        guard context == nil else { return }
        let token = session
        let request = LAContext()
        let destination = newSpace ? UUID().uuidString : space
        context = request
        Task {
            defer {
                request.invalidate()
                if token == session { context = nil; catalogTask = nil }
            }
            do {
                let value = try await Vault.unlock(request, space: destination)
                guard token == session, !Task.isCancelled else { return }
                let directory = Vault.directory(destination)
                let task = Task.detached(priority: .userInitiated) { try VaultAlbum.catalog(in: directory, key: value) }
                catalogTask = task
                let catalog = try await task.value
                guard token == session, !Task.isCancelled else { return }
                let all = catalog.albums
                if !destination.isEmpty, !spaces.contains(destination) {
                    savedSpaces = (spaces + [destination]).joined(separator: "|")
                }
                space = destination
                unreadableAlbums = catalog.unreadable
                albums = all
                guard let first = all.first else { throw VaultFailure.format }
                Vault.beginThumbnailCache()
                key = value
                open(first)
                if recover { restoring = true; transfer = true }
            } catch let error as VaultFailure {
                guard token == session else { return }
                issue = error.localizedDescription
            } catch is CocoaError {
                if token == session { issue = VaultFailure.catalog.localizedDescription }
            } catch {
                if token == session { issue = "未能解锁。请确认已设置设备密码和生物识别，并已允许 Lumina 使用。原有文件会保留。" }
            }
        }
    }

    private func lock() {
        session = UUID()
        key = nil
        Vault.clearThumbnailCache()
        albums = []
        files = []
        current = nil
        transfer = false
        checking = false
        checkpoint = nil
        corruptMarker = false
        creating = false
        deleting = false
        title = ""
        picking = []
        retryItems = []
        working = false
        selected = nil
        catalogTask?.cancel()
        catalogTask = nil
        unreadableAlbums = 0
        context?.invalidate()
        context = nil
    }
}

struct QuickVaultImportSheet: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scene
    @State private var batch: VaultImportBatch
    let onDone: (String) -> Void

    @AppStorage("private.spaces") private var savedSpaces = ""
    @State private var space = ""
    @State private var operation: Task<Void, Never>?
    private var spaces: [String] { savedSpaces.split(separator: "|").compactMap { UUID(uuidString: String($0))?.uuidString } }
    @State private var key: SymmetricKey?
    @State private var albums = [VaultAlbum]()
    @State private var selectedAlbumID: URL?
    @State private var authenticating = false
    @State private var importing = false
    @State private var version = VaultImportVersion.original
    @State private var acceptStillOnly = false
    @State private var issue: String?

    init(items: [GalleryItem], onDone: @escaping (String) -> Void) {
        _batch = State(initialValue: VaultImportBatch(items))
        self.onDone = onDone
    }

    private var canImport: Bool {
        selectedAlbumID != nil && batch.remaining > 0 && (batch.liveCount == 0 || acceptStillOnly)
    }

    var body: some View {
        NavigationStack {
            Form {
                if key == nil {
                    Section {
                        if !spaces.isEmpty {
                            Picker("私密空间", selection: $space) {
                                Text("原有空间").tag("")
                                ForEach(spaces.indices, id: \.self) { i in Text("恢复空间 \(i + 1)").tag(spaces[i]) }
                            }.disabled(authenticating)
                        }
                        Button("使用面容 / 触控 ID 解锁私密相册", systemImage: "faceid") {
                            operation = Task { await unlock() }
                        }
                        .galleryPrimaryAction()
                        .disabled(authenticating)
                    } footer: {
                        Text("将把选中的 \(batch.count) 项加密复制到本机私密相册，系统相册和 NAS 原件不会被删除。")
                    }
                } else {
                    Section("目标私密相册") {
                        Picker("加密存入", selection: $selectedAlbumID) {
                            ForEach(albums) { album in Text(album.name).tag(Optional(album.id)) }
                        }.disabled(importing || batch.completed > 0)
                    }
                    Section {
                        if batch.hasLocal {
                            Picker("本机导入版本", selection: $version) {
                                Text("原片").tag(VaultImportVersion.original)
                                Text("系统编辑成片").tag(VaultImportVersion.rendered)
                            }.disabled(importing)
                            if version == .rendered {
                                Text("未编辑的项目保存原片。已编辑但无法读取成片时会停止，可为剩余项目改选原片。")
                                    .font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                        if batch.liveCount > 0 {
                            Toggle("同意将 \(batch.liveCount) 张实况照片仅存为静态画面", isOn: $acceptStillOnly)
                                .disabled(importing || batch.completed > 0)
                        }
                    } header: {
                        Text("导入范围")
                    } footer: {
                        Text("每项仅保存一个文件，不含实况动态片段、其他版本或编辑记录。仅在 NAS 上的项目保存 NAS 原件。请保留源文件。")
                    }
                    Section {
                        if importing {
                            ProgressView("正在加密导入 \(batch.completed) / \(batch.count)…",
                                         value: Double(batch.completed), total: Double(max(1, batch.count)))
                        } else {
                            Button {
                                operation = Task { await runImport() }
                            } label: {
                                if batch.completed > 0 {
                                    Label("重试剩余 \(batch.remaining) 项", systemImage: "arrow.clockwise")
                                } else {
                                    Label("加密导入 \(batch.count) 项", systemImage: "lock.fill")
                                }
                            }
                            .galleryPrimaryAction()
                            .disabled(!canImport)
                        }
                    } footer: {
                        Text("照片和视频将以 AES-GCM 加密保存在设备本地，导入后原件保留。")
                    }
                }
                if let issue { Text(issue).foregroundStyle(.red).font(.footnote) }
            }
            .navigationTitle("加入私密相册").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(importing) }
            }
            .interactiveDismissDisabled(importing)
            .privacySensitive()
            .onChange(of: scene) { _, phase in
                if phase == .background { operation?.cancel(); key = nil; Vault.clearThumbnailCache(); albums = []; dismiss() }
            }
            .onDisappear { operation?.cancel(); key = nil; Vault.clearThumbnailCache(); albums = [] }
            .task { if spaces.isEmpty { await unlock() } }
        }
    }

    private func unlock() async {
        guard !authenticating, key == nil else { return }
        authenticating = true
        issue = nil
        let context = LAContext()
        defer { context.invalidate(); authenticating = false }
        do {
            let sym = try await Vault.unlock(context, space: space)
            let dir = Vault.directory(space)
            let catalog = try await Task.detached(priority: .userInitiated) {
                try VaultAlbum.catalog(in: dir, key: sym)
            }.value
            guard !Task.isCancelled, scene != .background else { return }
            key = sym
            albums = catalog.albums
            selectedAlbumID = catalog.albums.first?.id
        } catch {
            issue = error.localizedDescription
        }
    }

    private func runImport() async {
        guard let key, let target = albums.first(where: { $0.id == selectedAlbumID }), !importing, canImport else { return }
        let access = store.api
        importing = true
        issue = nil
        defer { importing = false }
        do {
            while let item = batch.next {
                try Task.checkCancellation()
                let tempDir = VaultLease.staging.appending(path: "import-" + UUID().uuidString, directoryHint: .isDirectory)
                try VaultAlbum.prepare(tempDir)
                defer { try? FileManager.default.removeItem(at: tempDir) }
                let sourceURL: URL
                let isMovie = item.video
                if let local = item.local {
                    let asset = try UploadModel.asset(local.id)
                    guard asset.modificationDate?.timeIntervalSince1970 == local.modified,
                          asset.mediaSubtypes.contains(.photoLive) == local.live else { throw TransferError.changedAsset }
                    let resources = PHAssetResource.assetResources(for: asset)
                    guard let index = version.resourceIndex(movie: isMovie, types: resources.map(\.type)) else {
                        throw TransferError.unsupported
                    }
                    let resource = resources[index]
                    let filename = (UploadModel.resourceFilename(resource) as NSString).lastPathComponent
                    let dest = tempDir.appending(path: filename)
                    let opts = PHAssetResourceRequestOptions()
                    opts.isNetworkAccessAllowed = false
                    _ = try await ResourceStream().read(resource, options: opts, destination: dest, role: "vault", filename: filename)
                    try AssetReadCheck(id: local.id, omitHidden: true, modified: asset.modificationDate).check()
                    try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: dest.path)
                    sourceURL = dest
                } else if let selected = item.remote, let api = access, api.matchesAccess(store.api) {
                    let remote = try await OfflineFiles.shared.exportVersion(selected, api: api, offline: store.offline)
                    guard store.visibleScope == api.session.scope else { throw GalleryError.expired }
                    if let offline = try await OfflineFiles.shared.export(remote, session: api.session, motion: false, directory: tempDir) {
                        try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: offline.path)
                        sourceURL = offline
                    } else if !store.offline {
                        let downloaded = try await api.original(remote, motion: false, directory: tempDir)
                        try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: downloaded.path)
                        sourceURL = downloaded
                    } else {
                        throw TransferError.unavailable
                    }
                } else {
                    throw TransferError.unavailable
                }
                try Task.checkCancellation()
                guard scene == .active, access?.matchesAccess(store.api) != false else { throw CancellationError() }
                if !isMovie {
                    let bytes = try sourceURL.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                    guard bytes <= 256 * VaultArchive.chunk,
                          CGImageSourceCreateWithURL(sourceURL as CFURL, nil) != nil else { throw TransferError.unsupported }
                }
                let task = Task.detached(priority: .userInitiated) {
                    try VaultArchive.add(file: sourceURL, movie: isMovie, to: target, key: key)
                }
                try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
                batch.didStore(item)
                try Task.checkCancellation()
            }
            if batch.liveCount > 0 {
                onDone(String(localized: "已导入 \(batch.completed) 项，实况照片仅保存静态画面。"))
            } else {
                onDone(String(localized: "已加密导入 \(batch.completed) 项到「\(target.name)」"))
            }
            dismiss()
        } catch {
            issue = String(localized: "已导入 \(batch.completed) / \(batch.count) 项：\(error.localizedDescription)")
        }
    }
}
