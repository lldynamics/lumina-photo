import AVKit
import CryptoKit
import LocalAuthentication
import PhotosUI
import Security
import SwiftUI
import UniformTypeIdentifiers

private enum Vault {
    static func directory(_ space: String) -> URL {
        URL.applicationSupportDirectory.appending(path: space.isEmpty ? "PrivatePhotos" : "PrivatePhotos-" + space)
    }

    @MainActor static func unlock(_ context: LAContext, space: String) async throws -> SymmetricKey {
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) else { throw GalleryError.access }
        let verified: Bool = await withCheckedContinuation { continuation in
            context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: "解锁此设备上的私密相册") { success, _ in
                continuation.resume(returning: success)
            }
        }
        guard verified else { throw GalleryError.access }
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.jinfang.lumina.private.v1",
            kSecAttrAccount as String: space.isEmpty ? "photos" : "photos." + space,
            kSecUseAuthenticationContext as String: context,
        ]
        var read = query
        read[kSecReturnData as String] = true
        var found: CFTypeRef?
        let status = SecItemCopyMatching(read as CFDictionary, &found)
        if status == errSecSuccess, let data = found as? Data, data.count == 32 { return SymmetricKey(data: data) }
        let root = directory(space)
        if FileManager.default.fileExists(atPath: root.path),
           try !FileManager.default.contentsOfDirectory(atPath: root.path).isEmpty { throw VaultFailure.locked }
        guard status == errSecItemNotFound, let acl = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, .biometryCurrentSet, nil) else { throw GalleryError.access }
        let key = SymmetricKey(size: .bits256)
        query[kSecAttrAccessControl as String] = acl
        query[kSecValueData as String] = key.withUnsafeBytes { Data($0) }
        guard SecItemAdd(query as CFDictionary, nil) == errSecSuccess else { throw GalleryError.access }
        return key
    }

    static func read(_ url: URL, key: SymmetricKey, small: Bool) async throws -> UIImage {
        let bytes = try VaultArchive.image(url, key: key)
        guard let image = UIImage(data: bytes) else { throw GalleryError.invalid }
        if small { return await image.byPreparingThumbnail(ofSize: CGSize(width: 320, height: 320)) ?? image }
        return image
    }
}

// Leases cover only temporary, fully protected files. On relaunch, remove remnants
// of interrupted imports or playback before any new leases are created.
private final class VaultLease: Sendable {
    static let staging = FileManager.default.temporaryDirectory.appending(path: "LuminaPrivateSession")
    static let cleanOnce: Void = {
        if FileManager.default.fileExists(atPath: staging.path) { try? FileManager.default.removeItem(at: staging) }
    }()
    let url: URL
    init(ext: String, source: URL? = nil) throws {
        _ = Self.cleanOnce
        try VaultAlbum.prepare(Self.staging)
        url = Self.staging.appending(path: UUID().uuidString).appendingPathExtension(ext)
        if let source {
            do {
                try FileManager.default.copyItem(at: source, to: url)
                try FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: url.path)
            } catch { try? FileManager.default.removeItem(at: url); throw error }
        }
    }
    func close() { try? FileManager.default.removeItem(at: url) }
    deinit { close() }
}

private struct PickedFile: Transferable {
    let lease: VaultLease
    let movie: Bool
    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie) { input in
            PickedFile(lease: try VaultLease(ext: "mov", source: input.file), movie: true)
        }
        FileRepresentation(importedContentType: .image) { input in
            PickedFile(lease: try VaultLease(ext: "photo", source: input.file), movie: false)
        }
    }
}

private struct SecureImage: View {
    let url: URL
    let key: SymmetricKey
    var small: Bool
    @State private var image: UIImage?
    @State private var failed = false
    var body: some View {
        Group {
            if let image {
                if small { Image(uiImage: image).resizable().scaledToFill() }
                else { ZoomImage(image: image, tapped: {}, zoomChanged: { _ in }) }
            } else if failed { Image(systemName: "exclamationmark.triangle") }
            else { ProgressView() }
        }.task(id: url) {
            do {
                let result = try await Vault.read(url, key: key, small: small)
                try Task.checkCancellation()
                image = result
            } catch { failed = true }
        }.privacySensitive()
    }
}

private struct SecurePlayback: UIViewControllerRepresentable {
    let player: AVPlayer
    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let result = AVPlayerViewController()
        result.allowsPictureInPicturePlayback = false
        result.player = player
        return result
    }
    func updateUIViewController(_ view: AVPlayerViewController, context: Context) {}
    static func dismantleUIViewController(_ view: AVPlayerViewController, coordinator: ()) {
        view.player?.pause()
        view.player = nil
    }
}

private struct SecureVideo: View {
    let url: URL
    let key: SymmetricKey
    @State private var player: AVPlayer?
    @State private var lease: VaultLease?
    @State private var issue: String?
    @Environment(\.scenePhase) private var scene
    var body: some View {
        Group {
            if let player { SecurePlayback(player: player) }
            else if let issue { Text(issue) }
            else { ProgressView("正在验证视频…") }
        }
        .privacySensitive()
        .task(id: url) {
            do {
                let output = try VaultLease(ext: "mov")
                lease = output
                let job = Task.detached { try VaultArchive.extract(url, to: output.url, key: key) }
                try await withTaskCancellationHandler { try await job.value } onCancel: { job.cancel() }
                try Task.checkCancellation()
                let current = AVPlayer(url: output.url)
                current.allowsExternalPlayback = false
                player = current
            } catch { if !Task.isCancelled { issue = "解密失败，视频可能已损坏。" } }
        }
        .onChange(of: scene) { _, value in
            if value == .background { close() } else if value == .inactive { player?.pause() }
        }
        .onDisappear { close() }
    }

    private func close() {
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
        lease?.close()
        lease = nil
    }
}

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
    static func cleanInterruptedPlayback() { _ = VaultLease.cleanOnce }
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
                PhotosPicker(selection: $picking, maxSelectionCount: 20, matching: .any(of: [.images, .videos]),
                             preferredItemEncoding: .current) {
                    Label("导入照片与视频", systemImage: "plus").frame(maxWidth: .infinity)
                }.galleryPrimaryAction().disabled(working)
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
        working = true
        do {
            for item in picking {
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
            }
        } catch { if session == token { issue = error.localizedDescription } }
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
    let items: [GalleryItem]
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
    @State private var doneCount = 0
    @State private var issue: String?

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
                        Text("将把选中的 \(items.count) 项加密复制到本机私密相册，系统相册和 NAS 原件不会被删除。")
                    }
                } else {
                    Section("目标私密相册") {
                        Picker("加密存入", selection: $selectedAlbumID) {
                            ForEach(albums) { album in Text(album.name).tag(Optional(album.id)) }
                        }
                    }
                    Section {
                        if importing {
                            ProgressView("正在加密导入 \(doneCount) / \(items.count)…",
                                         value: Double(doneCount), total: Double(max(1, items.count)))
                        } else {
                            Button("加密导入 \(items.count) 项", systemImage: "lock.fill") {
                                operation = Task { await runImport() }
                            }
                            .galleryPrimaryAction()
                            .disabled(selectedAlbumID == nil || items.isEmpty)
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
                if phase == .background { operation?.cancel(); key = nil; albums = []; dismiss() }
            }
            .onDisappear { operation?.cancel(); key = nil; albums = [] }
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
        guard let key, let target = albums.first(where: { $0.id == selectedAlbumID }), !importing else { return }
        let access = store.api
        importing = true
        doneCount = 0
        issue = nil
        defer { importing = false }
        var imported = 0
        do {
            for item in items {
                try Task.checkCancellation()
                let tempDir = try mediaDirectory()
                defer { try? FileManager.default.removeItem(at: tempDir) }
                let sourceURL: URL
                let isMovie = item.video
                if let local = item.local,
                   let asset = PHAsset.fetchAssets(withLocalIdentifiers: [local.id], options: nil).firstObject,
                   let resource = PHAssetResource.assetResources(for: asset).first(where: { $0.type == (isMovie ? .video : .photo) }) {
                    let filename = (UploadModel.resourceFilename(resource) as NSString).lastPathComponent
                    let dest = tempDir.appending(path: filename)
                    let opts = PHAssetResourceRequestOptions()
                    opts.isNetworkAccessAllowed = false
                    _ = try await ResourceStream().read(resource, options: opts, destination: dest, role: "vault", filename: filename)
                    sourceURL = dest
                } else if let selected = item.remote, let api = store.api {
                    let remote = try await OfflineFiles.shared.exportVersion(selected, api: api, offline: store.offline)
                    guard store.visibleScope == api.session.scope else { throw GalleryError.expired }
                    if let offline = try await OfflineFiles.shared.export(remote, session: api.session, motion: false, directory: tempDir) {
                        sourceURL = offline
                    } else if !store.offline {
                        sourceURL = try await api.original(remote, motion: false, directory: tempDir)
                    } else {
                        throw TransferError.unavailable
                    }
                } else {
                    throw TransferError.unavailable
                }
                try Task.checkCancellation()
                guard scene == .active, access?.matchesAccess(store.api) != false else { throw CancellationError() }
                let lease = try VaultLease(ext: sourceURL.pathExtension.isEmpty ? (isMovie ? "mov" : "photo") : sourceURL.pathExtension, source: sourceURL)
                defer { lease.close() }
                try await Task.detached(priority: .userInitiated) {
                    try VaultArchive.add(file: lease.url, movie: isMovie, to: target, key: key)
                }.value
                try Task.checkCancellation()
                imported += 1
                doneCount = imported
            }
            onDone("已加密导入 \(imported) 项到「\(target.name)」")
            dismiss()
        } catch {
            issue = "已导入 \(imported) / \(items.count) 项：\(error.localizedDescription)"
        }
    }
}
