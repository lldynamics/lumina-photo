import AVKit
import Combine
import CryptoKit
import LocalAuthentication
import os
import PhotosUI
import Security
import SwiftUI
import UniformTypeIdentifiers

enum Vault {
    @MainActor private static let thumbCache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 160
        c.totalCostLimit = 32 * 1024 * 1024
        return c
    }()

    @MainActor static func clearThumbnailCache() {
        thumbCache.removeAllObjects()
    }

    static func directory(_ space: String) -> URL {
        URL.applicationSupportDirectory.appending(path: space.isEmpty ? "PrivatePhotos" : "PrivatePhotos-" + space)
    }

    @MainActor static func unlock(_ context: LAContext, space: String) async throws -> SymmetricKey {
        var authError: NSError?
        if !context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &authError) {
            // If biometrics are temporarily locked out (e.g. 5 failed attempts), verify device passcode first
            // so iOS re-enables biometrics for the biometryCurrentSet keychain item.
            if (authError as? LAError)?.code == .biometryLockout,
               context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) {
                let recovered: Bool = await withCheckedContinuation { continuation in
                    context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "输入设备密码以重新启用生物识别解锁私密相册") { success, _ in
                        continuation.resume(returning: success)
                    }
                }
                guard recovered, context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) else {
                    throw GalleryError.access
                }
            } else {
                throw GalleryError.access
            }
        }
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
        let cacheKey = url.path
        if small, let hit = await MainActor.run(body: { thumbCache.object(forKey: cacheKey as NSString) }) {
            return hit
        }
        let bytes = try VaultArchive.image(url, key: key)
        try Task.checkCancellation()
        if small, let source = CGImageSourceCreateWithData(bytes as CFData, nil) {
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 320,
                kCGImageSourceShouldCache: false,
                kCGImageSourceShouldCacheImmediately: true
            ]
            if let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) {
                let thumb = UIImage(cgImage: cg)
                let prepared = thumb.preparingForDisplay() ?? thumb
                let cost = max(1, cg.bytesPerRow * cg.height)
                await MainActor.run { thumbCache.setObject(prepared, forKey: cacheKey as NSString, cost: cost) }
                return prepared
            }
        }
        guard let image = UIImage(data: bytes) else { throw GalleryError.invalid }
        if small {
            let thumb = await image.byPreparingThumbnail(ofSize: CGSize(width: 320, height: 320)) ?? image
            await MainActor.run { thumbCache.setObject(thumb, forKey: cacheKey as NSString, cost: 320 * 320 * 4) }
            return thumb
        }
        return image
    }
}

// Leases cover only temporary, fully protected files. On relaunch, remove remnants
// of interrupted imports or playback before any new leases are created.
final class VaultLease: Sendable {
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

struct PickedFile: Transferable {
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

struct SecureImage: View {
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

// state guards job registration and shutdown. VideoReader serializes reads with close.
final class VaultVideoLoader: NSObject, AVAssetResourceLoaderDelegate, Sendable {
    private let reader: VaultArchive.VideoReader
    private let queue = DispatchQueue(label: "Lumina.vault.video", qos: .userInitiated)
    private let onFailure: @Sendable () -> Void
    private struct State {
        var jobs = [ObjectIdentifier: Task<Void, Never>]()
        var stopped = false
    }
    private let state = OSAllocatedUnfairLock(initialState: State())

    init(reader: VaultArchive.VideoReader, onFailure: @escaping @Sendable () -> Void) {
        self.reader = reader
        self.onFailure = onFailure
    }

    func asset() -> AVURLAsset {
        let ext = reader.contentType == "public.mpeg-4" ? "mp4"
            : reader.contentType == "com.apple.m4v-video" ? "m4v" : "mov"
        let url = URL(string: "lumina-vault://clip/\(UUID().uuidString).\(ext)")!
        let asset = AVURLAsset(url: url)
        asset.resourceLoader.setDelegate(self, queue: queue)
        return asset
    }

    func stop() {
        let tasks = state.withLock { st -> [Task<Void, Never>] in
            st.stopped = true
            let list = Array(st.jobs.values)
            st.jobs.removeAll()
            return list
        }
        tasks.forEach { $0.cancel() }
        reader.close()
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader, didCancel loadingRequest: AVAssetResourceLoadingRequest) {
        let task = state.withLock { $0.jobs.removeValue(forKey: ObjectIdentifier(loadingRequest)) }
        task?.cancel()
    }

    func resourceLoader(
        _ resourceLoader: AVAssetResourceLoader,
        shouldWaitForLoadingOfRequestedResource loadingRequest: AVAssetResourceLoadingRequest
    ) -> Bool {
        guard loadingRequest.request.url?.scheme == "lumina-vault" else { return false }
        if state.withLock(\.stopped) {
            loadingRequest.finishLoading(with: CocoaError(.userCancelled))
            return true
        }
        if let info = loadingRequest.contentInformationRequest {
            if let types = info.allowedContentTypes, !types.isEmpty, !types.contains(reader.contentType) {
                loadingRequest.finishLoading(with: VaultFailure.format)
                onFailure()
                return true
            }
            info.contentType = reader.contentType
            info.contentLength = reader.contentLength
            info.isByteRangeAccessSupported = true
        }
        guard let dataRequest = loadingRequest.dataRequest else {
            loadingRequest.finishLoading()
            return true
        }
        let id = ObjectIdentifier(loadingRequest)
        let reader = self.reader
        let task = Task.detached(priority: .userInitiated) { [weak self] in
            // Complete registration on the serial delegate queue before retiring
            // even a zero-length request that can finish immediately.
            defer {
                self?.queue.async { [weak self] in
                    _ = self?.state.withLock { $0.jobs.removeValue(forKey: id) }
                }
            }
            do {
                guard let self else { return }
                try reader.stream(requestedOffset: dataRequest.requestedOffset, currentOffset: dataRequest.currentOffset,
                                  requestedLength: dataRequest.requestedLength, toEnd: dataRequest.requestsAllDataToEndOfResource,
                                  cancelled: { loadingRequest.isCancelled || self.state.withLock(\.stopped) },
                                  respond: { dataRequest.respond(with: $0) })
                guard !loadingRequest.isCancelled else { return }
                guard !Task.isCancelled, !self.state.withLock(\.stopped) else { throw CancellationError() }
                loadingRequest.finishLoading()
            } catch {
                guard !loadingRequest.isCancelled else { return }
                if Task.isCancelled || error is CancellationError || self?.state.withLock(\.stopped) != false {
                    loadingRequest.finishLoading(with: CocoaError(.userCancelled))
                    return
                }
                loadingRequest.finishLoading(with: error)
                self?.onFailure()
            }
        }
        let cancelledEarly = state.withLock { st -> Bool in
            if st.stopped { return true }
            st.jobs[id] = task
            return false
        }
        if cancelledEarly { task.cancel() }
        return true
    }
}

struct SecureVideo: View {
    let url: URL
    let key: SymmetricKey
    @State private var player: AVPlayer?
    @State private var loader: VaultVideoLoader?
    @State private var issue: String?
    @State private var playbackID: UUID?
    @Environment(\.scenePhase) private var scene
    var body: some View {
        // Keep the task and teardown attached to one stable container while
        // verification, playback and the error message replace each other.
        ZStack {
            if let issue { Text(issue).accessibilityIdentifier("vault.playback.error") }
            else if let player, let item = player.currentItem {
                SecurePlayback(player: player)
                    .onReceive(item.publisher(for: \.status).receive(on: DispatchQueue.main)) { status in
                        if status == .failed, self.player?.currentItem === item { failPlayback() }
                    }
                    .onReceive(NotificationCenter.default.publisher(for: AVPlayerItem.failedToPlayToEndTimeNotification,
                                                                    object: item).receive(on: DispatchQueue.main)) { _ in
                        if self.player?.currentItem === item { failPlayback() }
                    }
            }
            else { ProgressView("正在验证视频…") }
        }
        .privacySensitive()
        .task(id: url) {
            close()
            issue = nil
            let id = UUID()
            playbackID = id
            do {
                let job = Task.detached(priority: .userInitiated) {
                    try VaultArchive.VideoReader(file: url, key: key)
                }
                let reader = try await withTaskCancellationHandler { try await job.value } onCancel: { job.cancel() }
                guard !Task.isCancelled, playbackID == id, scene != .background else { reader.close(); return }
                let streamLoader = VaultVideoLoader(reader: reader) {
                    Task { @MainActor in
                        if playbackID == id { failPlayback() }
                    }
                }
                loader = streamLoader
                let current = AVPlayer(playerItem: AVPlayerItem(asset: streamLoader.asset()))
                current.allowsExternalPlayback = false
                player = current
            } catch { if !Task.isCancelled, playbackID == id { failPlayback() } }
        }
        .onChange(of: scene) { _, value in
            if value == .background { close() } else if value == .inactive { player?.pause() }
        }
        .onDisappear { close() }
    }

    private func failPlayback() {
        issue = String(localized: "无法解密或播放视频。请检查文件是否完整、格式是否受支持。")
        close()
    }

    private func close() {
        playbackID = nil
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
        loader?.stop()
        loader = nil
    }
}
