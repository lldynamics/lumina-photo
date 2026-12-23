import AVKit
import CryptoKit
import SwiftUI
import UniformTypeIdentifiers

// AVFoundation requests byte ranges using a private scheme. Only the authenticated
// transport contacts the original server, including for seeks.
@MainActor
final class FilmLoader: NSObject, @preconcurrency AVAssetResourceLoaderDelegate {
    let api: GalleryAPI
    let photo: RemotePhoto
    private var jobs = [ObjectIdentifier: Task<Void, Never>]()
    private var chunkCache: [(range: ClosedRange<Int64>, data: Data)] = []
    private let maxCachedChunks = 4
    init(api: GalleryAPI, photo: RemotePhoto) {
        self.api = api
        self.photo = photo
    }

    func asset() -> AVURLAsset {
        let url = URL(string: "lumina-video://media/\(photo.id)")!
        let asset = AVURLAsset(url: url)
        asset.resourceLoader.setDelegate(self, queue: .main)
        return asset
    }

    func stop() {
        jobs.values.forEach { $0.cancel() }
        jobs.removeAll()
        chunkCache.removeAll()
    }

    private func cachedSlice(from position: Int64, end: Int64) -> Data? {
        for entry in chunkCache where entry.range.contains(position) {
            let availableEnd = min(end - 1, entry.range.upperBound)
            let startOffset = Int(position - entry.range.lowerBound)
            let length = Int(availableEnd - position + 1)
            if startOffset >= 0, startOffset + length <= entry.data.count, length > 0 {
                return entry.data.subdata(in: startOffset..<(startOffset + length))
            }
        }
        return nil
    }

    private func rememberChunk(_ range: ClosedRange<Int64>, data: Data) {
        chunkCache.removeAll { $0.range == range }
        chunkCache.append((range, data))
        if chunkCache.count > maxCachedChunks {
            chunkCache.removeFirst(chunkCache.count - maxCachedChunks)
        }
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader, didCancel request: AVAssetResourceLoadingRequest) {
        jobs.removeValue(forKey: ObjectIdentifier(request))?.cancel()
    }

    func resourceLoader(
        _ resourceLoader: AVAssetResourceLoader,
        shouldWaitForLoadingOfRequestedResource request: AVAssetResourceLoadingRequest
    ) -> Bool {
        guard photo.fileSize > 0 else { return false }
        if let info = request.contentInformationRequest {
            info.contentType =
                UTType(filenameExtension: (photo.filename as NSString).pathExtension)?.identifier
                ?? UTType.mpeg4Movie.identifier
            info.contentLength = photo.fileSize
            info.isByteRangeAccessSupported = true
        }
        guard let data = request.dataRequest else {
            request.finishLoading()
            return true
        }
        let id = ObjectIdentifier(request)
        jobs[id] = Task {
            defer { jobs[id] = nil }
            do {
                guard data.requestedOffset >= 0, data.requestedOffset <= photo.fileSize, data.requestedLength >= 0 else {
                    throw GalleryError.invalid
                }
                var position = max(data.requestedOffset, data.currentOffset)
                let requested = min(photo.fileSize - data.requestedOffset, Int64(data.requestedLength))
                let end = data.requestsAllDataToEndOfResource ? photo.fileSize : data.requestedOffset + requested
                let chunkStep: Int64 = (end - position) > 2 * 1024 * 1024 ? 2 * 1024 * 1024 : 1024 * 1024
                while position < end {
                    try Task.checkCancellation()
                    if let cached = cachedSlice(from: position, end: end) {
                        data.respond(with: cached)
                        position += Int64(cached.count)
                        continue
                    }
                    let last = min(end - position, chunkStep) + position - 1
                    var http = try api.authorizedRequest("media/\(photo.id)/video")
                    http.setValue("bytes=\(position)-\(last)", forHTTPHeaderField: "Range")
                    let (bytes, response) = try await GalleryTransport.shared.data(for: http)
                    try Task.checkCancellation()
                    guard let http = response as? HTTPURLResponse, http.statusCode == 206,
                        http.value(forHTTPHeaderField: "Content-Range") == "bytes \(position)-\(last)/\(photo.fileSize)",
                        bytes.count == last - position + 1
                    else { throw GalleryError.mismatch }
                    rememberChunk(position...last, data: bytes)
                    data.respond(with: bytes)
                    position += Int64(bytes.count)
                }
                if !request.isCancelled { request.finishLoading() }
            } catch {
                if !request.isCancelled { request.finishLoading(with: error) }
            }
        }
        return true
    }
}

struct MoviePage: View {
    @Environment(GalleryStore.self) private var store
    let item: GalleryItem
    var motion = false
    var immersive = false
    var toggleFullscreen: (() -> Void)?
    @State private var speed: Float = 1
    @State private var player: AVPlayer?
    @State private var loader: FilmLoader?
    @State private var errorMessage: String?
    @State private var quality = "原画"
    @State private var allowCloud = false
    @State private var cloudProgress: Double?
    @State private var downloadProgress = ImageProgress()
    private var key: String {
        item.local.map(ReplicaState.localProgressKey) ?? ReplicaState.progressKey(item, scope: store.visibleScope)
    }

    var body: some View {
        VStack {
            if let player {
                SystemMovie(player: player)
                    .overlay(alignment: .topTrailing) {
                        if let toggleFullscreen {
                            Button(immersive ? "退出全屏" : "全屏播放", systemImage: immersive ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right", action: toggleFullscreen)
                                .labelStyle(.iconOnly).frame(width: 44, height: 44).background(.thinMaterial, in: Circle()).padding()
                        }
                    }
            } else if let errorMessage {
                ContentUnavailableView {
                    Label("无法播放", systemImage: "play.slash")
                } description: {
                    Text(errorMessage)
                } actions: {
                    if item.local != nil && !allowCloud && !motion {
                        Button("从 iCloud 下载播放", systemImage: "icloud.and.arrow.down") {
                            allowCloud = true
                        }.buttonStyle(.borderedProminent)
                    }
                }
            } else if let cloudProgress {
                ProgressView("正在从 iCloud 下载视频 · \(Int(cloudProgress * 100))%", value: cloudProgress)
                    .frame(maxWidth: 240)
            } else if let fraction = downloadProgress.fraction {
                ProgressView("正在准备\(quality) · \(Int(fraction * 100))%", value: fraction)
                    .frame(maxWidth: 240)
            } else {
                ProgressView(allowCloud ? "正在从 iCloud 读取视频…" : quality == "原画" ? "正在读取视频…" : "正在准备\(quality)版本…")
            }
            if !motion && !immersive, let player {
                HStack {
                    Menu {
                        ForEach([Float(0.5), 0.75, 1, 1.25, 1.5, 2], id: \.self) { rate in
                            Button(String(format: "%g×", rate)) {
                                speed = rate
                                player.defaultRate = rate
                                if player.rate > 0 { player.rate = rate }
                            }
                        }
                    } label: { Label(String(format: "%g×", speed), systemImage: "speedometer") }
                    .accessibilityLabel("播放速度")
                    Spacer()
                    if AVPictureInPictureController.isPictureInPictureSupported() {
                        Label("可在播放器中开启画中画", systemImage: "pip").font(.caption).foregroundStyle(.secondary)
                    }
                }.padding(.horizontal).frame(maxWidth: 520)
            }
            if item.remote != nil && !motion && !store.offline && !immersive {
                Picker("清晰度", selection: $quality) {
                    ForEach(["原画", "1080p", "720p", "下载播放"], id: \.self) { Text($0) }
                }.pickerStyle(.segmented).padding(.horizontal).frame(maxWidth: 520)
            }
        }
        .task(id: item.revision + quality + (allowCloud ? "-icloud" : "")) {
            let api = store.api
            var directory: URL?
            let active = quality
            let useCloud = allowCloud
            let resumeKey = key
            let legacyKey = ReplicaState.progressKey(item, scope: api?.session.scope)
            let engine = AVPlayer()
            var lastCheckpoint = Date()
            var source: FilmLoader?
            errorMessage = nil
            cloudProgress = nil
            downloadProgress = ImageProgress()
            defer {
                engine.pause()
                source?.stop()
                if player === engine {
                    remember(engine, key: resumeKey, track: store.visibleScope == api?.session.scope && api?.matchesAccess(store.api) != false)
                    player = nil
                    loader = nil
                }
                if let directory { try? FileManager.default.removeItem(at: directory) }
            }
            do {
                let input: AVPlayerItem
                if !motion, active == "原画", let id = item.local?.id,
                   let local = await PhoneMedia.player(id: id, allowNetwork: useCloud, progress: { value in
                       _ = Task { @MainActor in cloudProgress = value }
                   }) {
                    cloudProgress = nil
                    input = local
                } else if let api, let remote = item.remote, active == "原画" || motion || store.offline,
                          let file = try await OfflineFiles.shared.playbackFile(remote, api: api, offline: store.offline, motion: motion) {
                    input = AVPlayerItem(url: file)
                } else if let api, let remote = item.remote, !store.offline {
                    if active == "原画" && !motion {
                        let stream = FilmLoader(api: api, photo: remote)
                        source = stream
                        input = AVPlayerItem(asset: stream.asset())
                    } else {
                        let folder = try mediaDirectory()
                        directory = folder
                        let url: URL
                        if motion || active == "下载播放" {
                            url = try await api.original(remote, motion: motion, directory: folder, progress: downloadProgress.report)
                        } else {
                            var request = try api.authorizedRequest(
                                "media/\(remote.id)/video", query: ["transcode": "1", "quality": String(active.dropLast())])
                            request.timeoutInterval = 180
                            let (file, response) = try await GalleryTransport.shared.download(
                                for: request, delegate: ResourceProgress(downloadProgress.report))
                            defer { try? FileManager.default.removeItem(at: file) }
                            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw TransferError.unavailable }
                            url = folder.appending(path: "play.mp4")
                            try FileManager.default.moveItem(at: file, to: url)
                        }
                        input = AVPlayerItem(url: url)
                    }
                } else {
                    throw TransferError.unavailable
                }
                try Task.checkCancellation()
                guard store.visibleScope == api?.session.scope, api?.matchesAccess(store.api) != false else { throw GalleryError.expired }
                engine.replaceCurrentItem(with: input)
                player = engine
                loader = source
                let position = UserDefaults.standard.object(forKey: resumeKey) as? Double ??
                    UserDefaults.standard.double(forKey: legacyKey)
                if !motion, api?.unlockCookie == nil, position > 2 { await engine.seek(to: CMTime(seconds: position, preferredTimescale: 600)) }
                try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
                engine.defaultRate = speed
                engine.playImmediately(atRate: speed)
                while !Task.isCancelled {
                    try await Task.sleep(for: .seconds(1))
                    if input.status == .failed { throw input.error ?? TransferError.unavailable }
                    let checkpoint = Date().timeIntervalSince(lastCheckpoint) >= 20
                    remember(engine, key: resumeKey, track: checkpoint && store.visibleScope == api?.session.scope && api?.matchesAccess(store.api) != false)
                    if checkpoint { lastCheckpoint = Date() }
                }
            } catch {
                guard !Task.isCancelled else { return }
                cloudProgress = nil
                errorMessage = error.localizedDescription + (item.remote == nil ? "" : " 可切换清晰度或选择下载播放。")
                if let api { await store.handle(error, scope: api.session.scope) }
            }
        }
        .onChange(of: quality) { _, _ in if let player { remember(player, key: key) } }
    }

    private func remember(_ engine: AVPlayer, key: String, track: Bool = true) {
        let time = engine.currentTime().seconds
        guard track, !store.hasUnlockedFolders, !motion, time.isFinite, time > 1 else { return }
        let duration = engine.currentItem?.duration.seconds ?? .nan
        let position = duration.isFinite && time >= duration - 2 ? 0 : time
        if UserDefaults.standard.double(forKey: key) != position {
            UserDefaults.standard.set(position, forKey: key)
        }
        if track && key == self.key { store.sync.track([item]) }
    }
}

/// Lightweight muted looping preview for video tiles (context menu peek).
struct VideoHoverPreview: View {
    @Environment(GalleryStore.self) private var store
    let item: GalleryItem
    @State private var player: AVQueuePlayer?
    @State private var looper: AVPlayerLooper?

    var body: some View {
        ZStack {
            GalleryImage(item: item, cover: true)
            if let player {
                MutedPreviewLayer(player: player)
            }
        }
        .task(id: item.revision) {
            var tempDir: URL?
            defer {
                player?.pause()
                looper?.disableLooping()
                player = nil
                looper = nil
                if let tempDir { try? FileManager.default.removeItem(at: tempDir) }
            }
            var template: AVPlayerItem?
            if let id = item.local?.id {
                template = await PhoneMedia.player(id: id)
            } else if let remote = item.remote, let api = store.api {
                if let file = await OfflineFiles.shared.file(remote, session: api.session) {
                    template = AVPlayerItem(url: file)
                } else if !store.offline, remote.isMissing != true {
                    do {
                        let folder = try mediaDirectory()
                        tempDir = folder
                        let clip = try await api.videoPreview(remote, directory: folder)
                        template = AVPlayerItem(url: clip)
                    } catch { template = nil }
                }
            }
            guard !Task.isCancelled, let template else { return }
            let queue = AVQueuePlayer()
            queue.isMuted = true
            let loop = AVPlayerLooper(player: queue, templateItem: template)
            player = queue
            looper = loop
            queue.play()
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(60))
            }
        }
    }

    private struct MutedPreviewLayer: UIViewRepresentable {
        let player: AVQueuePlayer
        final class Host: UIView {
            override class var layerClass: AnyClass { AVPlayerLayer.self }
            var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
        }
        func makeUIView(context: Context) -> Host {
            let view = Host()
            view.playerLayer.videoGravity = .resizeAspectFill
            view.playerLayer.player = player
            return view
        }
        func updateUIView(_ uiView: Host, context: Context) {
            if uiView.playerLayer.player !== player { uiView.playerLayer.player = player }
        }
    }
}
