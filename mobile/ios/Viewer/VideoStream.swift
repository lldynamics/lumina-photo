import AVKit
import CryptoKit
import os
import SwiftUI
import UniformTypeIdentifiers

// AVFoundation requests byte ranges using a private scheme. Only the authenticated
// transport contacts the original server, including for seeks.
// The delegate queue and asynchronous fetches share only the locked jobs, failure and cache.
final class FilmLoader: NSObject, AVAssetResourceLoaderDelegate, Sendable {
    let api: GalleryAPI
    let photo: RemotePhoto
    private let queue = DispatchQueue(label: "Lumina.film.loader", qos: .userInitiated)
    private struct State {
        var jobs = [ObjectIdentifier: Task<Void, Never>]()
        var stopped = false
        var failure: Error?
        var chunkCache: [(range: ClosedRange<Int64>, data: Data)] = []
    }
    private let state = OSAllocatedUnfairLock(initialState: State())
    private let maxCachedChunks = 4
    var failure: Error? { state.withLock(\.failure) }

    init(api: GalleryAPI, photo: RemotePhoto) {
        self.api = api
        self.photo = photo
    }

    func asset() -> AVURLAsset {
        let url = URL(string: "lumina-video://media/\(photo.id)")!
        let asset = AVURLAsset(url: url)
        asset.resourceLoader.setDelegate(self, queue: queue)
        return asset
    }

    func stop() {
        let toCancel = state.withLock { st -> [Task<Void, Never>] in
            st.stopped = true
            let tasks = Array(st.jobs.values)
            st.jobs.removeAll()
            st.chunkCache.removeAll()
            return tasks
        }
        toCancel.forEach { $0.cancel() }
    }

    private func cachedSlice(from position: Int64, end: Int64) -> Data? {
        state.withLock { st in
            for entry in st.chunkCache where entry.range.contains(position) {
                let availableEnd = min(end - 1, entry.range.upperBound)
                let startOffset = Int(position - entry.range.lowerBound)
                let length = Int(availableEnd - position + 1)
                if startOffset >= 0, startOffset + length <= entry.data.count, length > 0 {
                    return entry.data.subdata(in: startOffset..<(startOffset + length))
                }
            }
            return nil
        }
    }

    private func rememberChunk(_ range: ClosedRange<Int64>, data: Data) {
        state.withLock { st in
            guard !st.stopped else { return }
            st.chunkCache.removeAll { $0.range == range }
            st.chunkCache.append((range, data))
            if st.chunkCache.count > maxCachedChunks {
                st.chunkCache.removeFirst(st.chunkCache.count - maxCachedChunks)
            }
        }
    }

    private static func matchesContentRange(_ header: String?, start: Int64, length: Int, total: Int64) -> Bool {
        guard let header, header.hasPrefix("bytes "), length > 0 else { return false }
        let rest = header.dropFirst(6)
        let parts = rest.split(separator: "/")
        guard parts.count == 2, Int64(parts[1]) == total else { return false }
        let bounds = parts[0].split(separator: "-")
        guard bounds.count == 2,
              let rangeStart = Int64(bounds[0]),
              let rangeEnd = Int64(bounds[1]) else { return false }
        return rangeStart == start && rangeEnd == start + Int64(length) - 1
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader, didCancel request: AVAssetResourceLoadingRequest) {
        let task = state.withLock { $0.jobs.removeValue(forKey: ObjectIdentifier(request)) }
        task?.cancel()
    }

    func resourceLoader(
        _ resourceLoader: AVAssetResourceLoader,
        shouldWaitForLoadingOfRequestedResource request: AVAssetResourceLoadingRequest
    ) -> Bool {
        guard photo.fileSize > 0, !state.withLock(\.stopped) else { return false }
        if let info = request.contentInformationRequest {
            let type = UTType(filenameExtension: (photo.filename as NSString).pathExtension)?.identifier
                ?? UTType.mpeg4Movie.identifier
            if let types = info.allowedContentTypes, !types.isEmpty, !types.contains(type) {
                request.finishLoading(with: GalleryError.invalid)
                return true
            }
            info.contentType = type
            info.contentLength = photo.fileSize
            info.isByteRangeAccessSupported = true
        }
        guard let data = request.dataRequest else {
            request.finishLoading()
            return true
        }
        let id = ObjectIdentifier(request)
        let pending = PlaybackRequest(request, data: data, queue: queue)
        let api = self.api
        let photo = self.photo
        let task = Task.detached(priority: .userInitiated) { [weak self] in
            var failure: Error?
            defer {
                let error = failure
                pending.finish(error) { [weak self] in
                    guard let self else { return false }
                    return self.state.withLock { state in
                        guard state.jobs.removeValue(forKey: id) != nil, !state.stopped else { return false }
                        if let error, !(error is CancellationError) { state.failure = error }
                        return true
                    }
                }
            }
            do {
                guard let self else { return }
                guard let range = PlaybackByteRange.remaining(
                    total: photo.fileSize, requestedOffset: pending.offset, currentOffset: pending.current,
                    requestedLength: pending.length, toEnd: pending.toEnd
                ) else {
                    throw GalleryError.invalid
                }
                var position = range.lowerBound
                let end = range.upperBound
                let chunkStep: Int64 = (end - position) > 2 * 1024 * 1024 ? 2 * 1024 * 1024 : 1024 * 1024
                while position < end {
                    try Task.checkCancellation()
                    if self.state.withLock(\.stopped) { return }
                    if let cached = self.cachedSlice(from: position, end: end) {
                        try Task.checkCancellation()
                        if self.state.withLock(\.stopped) { return }
                        try pending.respond(cached)
                        position += Int64(cached.count)
                        continue
                    }
                    let last = min(end - position, chunkStep) + position - 1
                    var http = try api.downloadRequest("media/\(photo.id)/video")
                    http.setValue("bytes=\(position)-\(last)", forHTTPHeaderField: "Range")
                    let (bytes, response) = try await GalleryTransport.shared.galleryData(
                        for: http, limit: Int(chunkStep) + 65_536
                    )
                    try Task.checkCancellation()
                    if self.state.withLock(\.stopped) { return }
                    if (response as? HTTPURLResponse)?.statusCode != 206 { try api.check(response) }
                    guard let httpResp = response as? HTTPURLResponse, httpResp.statusCode == 206,
                          !bytes.isEmpty, Int64(bytes.count) <= last - position + 1,
                          Self.matchesContentRange(
                              httpResp.value(forHTTPHeaderField: "Content-Range"),
                              start: position, length: bytes.count, total: photo.fileSize
                          )
                    else { throw GalleryError.mismatch }
                    let actualEnd = position + Int64(bytes.count) - 1
                    self.rememberChunk(position...actualEnd, data: bytes)
                    try pending.respond(bytes)
                    position += Int64(bytes.count)
                }
            } catch { failure = error }
        }
        let stopped = state.withLock { st in
            if !st.stopped { st.jobs[id] = task }
            return st.stopped
        }
        if stopped { task.cancel() }
        return true
    }
}

extension GalleryStore {
    // Full-file downloads follow the download center preference. Streaming
    // and already local playback keep their existing network policy.
    func playbackAPI(for quality: MovieQuality) -> GalleryAPI? {
        guard var source = api else { return nil }
        if quality == .download && downloads.wifiOnly { source.wifiOnly = true }
        return source
    }
}

// AVAudioSession is process-wide. Serialize the potentially blocking calls
// away from the main actor. A retiring page must not silence a newer player.
actor MovieAudioSession {
    static let shared = MovieAudioSession()
    private var owners: Set<UUID> = []

    private init() {}

    func acquire() -> UUID {
        let id = UUID()
        let session = AVAudioSession.sharedInstance()
        if owners.isEmpty { try? session.setCategory(.playback, mode: .moviePlayback) }
        try? session.setActive(true)
        owners.insert(id)
        return id
    }

    nonisolated func release(_ id: UUID) {
        Task { await finish(id) }
    }

    private func finish(_ id: UUID) {
        guard owners.remove(id) != nil, owners.isEmpty else { return }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

struct MoviePage: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.scenePhase) private var scene
    let item: GalleryItem
    var motion = false
    var immersive = false
    var toggleFullscreen: (() -> Void)?
    var onMotionFinished: (@MainActor @Sendable () -> Void)? = nil
    @State private var speed: Float = 1
    @State private var player: AVPlayer?
    @State private var errorMessage: String?
    @State private var quality = MovieQuality.original
    @State private var attempt = UUID()
    @State private var access: GalleryAPI?
    @State private var resumeAt: Double?
    @State private var offset = 0.0
    @State private var bufferedUntil: Double?
    @State private var buffering = MovieBuffering()
    @State private var allowCloud = false
    @State private var cloudProgress: Double?
    @State private var downloadProgress = ImageProgress()
    @State private var hlsBackgrounded = false
    private var key: String {
        item.local.map(ReplicaState.localProgressKey) ?? ReplicaState.progressKey(item, scope: store.visibleScope)
    }
    private var allowPiP: Bool {
        !motion && (item.remote == nil || (access?.unlockCookie == nil && !store.hasUnlockedFolders
            && access?.permitsPlayback(with: store.playbackAPI(for: quality)) == true))
    }

    private var transferLabel: String {
        let amount = ByteCountFormatter.string(fromByteCount: downloadProgress.bytes, countStyle: .file)
        if let fraction = downloadProgress.fraction { return "已接收 \(amount) · \(Int(fraction * 100))%" }
        return "已接收 \(amount)"
    }

    private var preparation: String {
        if allowCloud && quality == .original { return String(localized: "正在从 iCloud 读取视频…") }
        if quality.transcoded { return String(localized: "正在准备 \(quality.displayTitle) 转码…") }
        return quality == .download || motion ? String(localized: "正在下载原件…") : String(localized: "正在读取视频…")
    }

    private func restart(_ next: MovieQuality) {
        if let player, player.currentItem?.status == .readyToPlay {
            let time = player.currentTime().seconds
            if time.isFinite { resumeAt = max(0, time + offset) }
        }
        quality = next
        attempt = UUID()
    }

    @ViewBuilder private var playbackStatus: some View {
        if buffering.waiting {
            HStack {
                ProgressView().controlSize(.small)
                Text("正在缓冲…")
                if let next = buffering.suggestion {
                    Button("建议切换到 \(next.displayTitle)") { restart(next) }
                        .buttonStyle(.bordered)
                }
            }
        }
        if let bufferedUntil, !immersive {
            Text("\(transferLabel) · 已缓冲至 \(Duration.seconds(bufferedUntil).formatted(.time(pattern: .minuteSecond)))")
                .font(.caption).foregroundStyle(.secondary)
                .accessibilityIdentifier("movie.buffered")
        }
        if offset > 0 && !immersive {
            Button("从头播放", systemImage: "backward.end") {
                resumeAt = 0
                attempt = UUID()
            }.font(.caption)
        }
    }

    var body: some View {
        VStack {
            if let player {
                SystemMovie(player: player, allowPiP: allowPiP, expires: item.remote == nil ? nil : access?.session.expires)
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
                    Button("重试") { restart(quality) }.buttonStyle(.bordered)
                    if item.local != nil && !allowCloud && !motion {
                        Button("从 iCloud 下载播放", systemImage: "icloud.and.arrow.down") {
                            allowCloud = true
                        }.buttonStyle(.borderedProminent)
                    }
                }
            } else if let cloudProgress {
                ProgressView("正在从 iCloud 下载视频 · \(Int(cloudProgress * 100))%", value: cloudProgress)
                    .frame(maxWidth: 240)
            } else {
                if let fraction = downloadProgress.fraction {
                    ProgressView(preparation, value: fraction).frame(maxWidth: 240)
                } else {
                    ProgressView(preparation)
                }
                if downloadProgress.bytes > 0 { Text(transferLabel).font(.caption) }
            }
            if player != nil { playbackStatus }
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
                    if allowPiP && AVPictureInPictureController.isPictureInPictureSupported() {
                        Label("可在播放器中开启画中画", systemImage: "pip").font(.caption).foregroundStyle(.secondary)
                    }
                }.padding(.horizontal).frame(maxWidth: 520)
            }
            if item.remote != nil && !motion && !store.offline && !immersive {
                Picker("清晰度", selection: Binding(get: { quality }, set: restart)) {
                    ForEach(MovieQuality.allCases, id: \.self) { Text($0.displayTitle) }
                }.pickerStyle(.segmented).padding(.horizontal).frame(maxWidth: 520)
            }
        }
        .task(id: PlaybackID(attempt: attempt, revision: item.revision, cloud: allowCloud, offline: store.offline,
                             suspendMotion: motion && scene == .background)) {
            if motion && scene == .background { return }
            await play(attempt)
        }
        .onChange(of: store.api?.unlockEpoch) { _, _ in
            guard item.remote != nil else { return }
            if !motion, access?.permitsPlayback(with: store.playbackAPI(for: quality)) == true { return }
            restart(quality)
        }
        .onChange(of: store.api?.wifiOnly) { _, _ in
            if item.remote != nil { restart(quality) }
        }
        .onChange(of: store.downloads.wifiOnly) { _, _ in
            if item.remote != nil && quality == .download && !store.offline { restart(quality) }
        }
        .onChange(of: store.offline) { _, offline in
            if offline { restart(.original) }
        }
        .onChange(of: scene) { _, nextScene in
            guard item.remote != nil, !motion, quality.transcoded, !store.offline else { return }
            if nextScene == .background {
                let pipActive = PiPRegistry.shared.isActive(for: player)
                if !pipActive {
                    if let player, player.currentItem?.status == .readyToPlay {
                        let t = player.currentTime().seconds
                        if t.isFinite, t > 0 { resumeAt = max(0, t + offset) }
                    }
                    hlsBackgrounded = true
                }
            } else if nextScene == .active && hlsBackgrounded {
                hlsBackgrounded = false
                restart(quality)
            }
        }
    }

    private struct PlaybackID: Equatable {
        let attempt: UUID
        let revision: String
        let cloud: Bool
        let offline: Bool
        let suspendMotion: Bool
    }

    private func play(_ token: UUID) async {
        guard !Task.isCancelled, token == attempt else { return }
        let active = quality
        let api = store.playbackAPI(for: active)
        let resumeKey = key
        let legacyKey = ReplicaState.progressKey(item, scope: api?.session.scope)
        let offline = store.offline
        let progress = ImageProgress()
        var directory: URL?
        var source: FilmLoader?
        var hlsSource: HLSLocalProxy?
        var queue: MovieQueue?
        var engine: AVPlayer?
        let canTrack = !motion && api?.unlockCookie == nil
        let saved = UserDefaults.standard.object(forKey: resumeKey) as? Double ??
            UserDefaults.standard.double(forKey: legacyKey)
        var position = resumeAt ?? (canTrack && saved > 2 ? saved : 0)
        resumeAt = nil
        if !position.isFinite || position < 0 || (item.remote?.durationMs).map({ $0 > 0 && position >= Double($0) / 1000 }) == true {
            position = 0
        }
        var effectiveOffset: Double = 0
        func authorized() -> Bool {
            if item.remote == nil { return true }
            if motion { return api?.matchesAccess(store.api) == true && api?.session.isLocked == false }
            return api?.permitsPlayback(with: store.playbackAPI(for: active)) == true
        }
        func current() -> Bool {
            token == attempt && !Task.isCancelled && offline == store.offline && authorized()
        }
        func checkpoint() {
            guard let engine, player === engine, canTrack, authorized(), resumeKey == key else { return }
            let time = engine.currentTime().seconds + effectiveOffset
            guard time.isFinite, time > 1 else { return }
            let duration = queue.map { $0.finished ? $0.received : .nan } ?? engine.currentItem?.duration.seconds ?? .nan
            let value = duration.isFinite && time >= effectiveOffset + duration - 2 ? 0 : time
            if UserDefaults.standard.double(forKey: resumeKey) != value {
                UserDefaults.standard.set(value, forKey: resumeKey)
            }
            store.sync.track([item], access: store.api)
        }

        player = nil
        offset = 0
        bufferedUntil = nil
        buffering = MovieBuffering()
        errorMessage = nil
        cloudProgress = nil
        downloadProgress = progress
        @MainActor final class PlayerRef { weak var player: AVPlayer? }
        let playerRef = PlayerRef()
        var interruptionObserver: NSObjectProtocol?
        var audioOwner: UUID?
        defer {
            if let interruptionObserver { NotificationCenter.default.removeObserver(interruptionObserver) }
            checkpoint()
            let pipOwned = !motion && authorized() && api?.unlockCookie == nil && token == attempt
                && player === engine && PiPRegistry.shared.isActive(for: engine)
            if pipOwned, let activeEngine = engine {
                let capturedSource = source
                let capturedHLS = hlsSource
                let capturedDir = directory
                let capturedAudio = audioOwner
                PiPRegistry.shared.registerCleanup(for: activeEngine) {
                    activeEngine.pause()
                    capturedSource?.stop()
                    capturedHLS?.stop()
                    if let capturedDir { try? FileManager.default.removeItem(at: capturedDir) }
                    if let capturedAudio { MovieAudioSession.shared.release(capturedAudio) }
                }
            } else {
                if PiPRegistry.shared.isActive(for: engine) { PiPRegistry.shared.stopAll() }
                engine?.pause()
                source?.stop()
                hlsSource?.stop()
                if player === engine { player = nil }
                if let directory { try? FileManager.default.removeItem(at: directory) }
                if let audioOwner { MovieAudioSession.shared.release(audioOwner) }
            }
        }
        do {
            if let access, item.remote != nil {
                guard access.session.scope == api?.session.scope,
                      access.unlockCookie == nil || access.matchesAccess(api) else { throw GalleryError.expired }
            }
            access = api
            guard authorized() else { throw GalleryError.expired }
            try Task.checkCancellation()
            if !motion {
                audioOwner = await MovieAudioSession.shared.acquire()
                guard current() else { throw CancellationError() }
                interruptionObserver = NotificationCenter.default.addObserver(
                    forName: AVAudioSession.interruptionNotification,
                    object: AVAudioSession.sharedInstance(),
                    queue: .main
                ) { note in
                    guard let info = note.userInfo,
                          let rawType = info[AVAudioSessionInterruptionTypeKey] as? UInt,
                          let type = AVAudioSession.InterruptionType(rawValue: rawType) else { return }
                    let shouldResume = (info[AVAudioSessionInterruptionOptionKey] as? UInt)
                        .map { AVAudioSession.InterruptionOptions(rawValue: $0).contains(.shouldResume) } ?? false
                    Task { @MainActor in
                        if type == .began {
                            playerRef.player?.pause()
                        } else if type == .ended && shouldResume {
                            playerRef.player?.play()
                        }
                    }
                }
            }
            if active.transcoded, !motion, !offline, let api, let remote = item.remote {
                // Prefer on-demand authenticated HLS for native seeking, bounded memory/disk and PiP.
                // Seamlessly fall back to progressive fMP4 for older NAS servers without /hls/.
                var prefetchedHLS: Data?
                do {
                    let hlsReq = try HLSPlaylistRewriter.playlistRequest(api: api, photo: remote, quality: active)
                    let (raw, resp) = try await GalleryTransport.shared.galleryData(for: hlsReq, limit: 2 * 1024 * 1024)
                    try Task.checkCancellation()
                    let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                    if code == 200, let text = String(data: raw, encoding: .utf8),
                       let rewritten = try? HLSPlaylistRewriter.rewritePlaylist(
                           text, photoID: remote.id, quality: active, relativeSegments: true
                       ) {
                        prefetchedHLS = rewritten
                    } else if code == 401 || code == 403 {
                        try api.check(resp)
                    }
                } catch is CancellationError {
                    throw CancellationError()
                } catch let err where api.session.invalidated(by: err) {
                    throw err
                } catch GalleryError.access {
                    throw GalleryError.access
                } catch {
                    prefetchedHLS = nil
                }

                if let prefetchedHLS {
                    guard current() else { throw GalleryError.expired }
                    let proxy = HLSLocalProxy(api: api, photo: remote, quality: active, initialPlaylist: prefetchedHLS)
                    hlsSource = proxy
                    let localURL = try await proxy.start()
                    guard current() else { throw GalleryError.expired }
                    let input = AVPlayerItem(url: localURL)
                    let movie = AVPlayer(playerItem: input)
                    engine = movie
                    playerRef.player = movie
                    if position > 0 {
                        await movie.seek(to: CMTime(seconds: position, preferredTimescale: 600),
                                         toleranceBefore: .zero, toleranceAfter: .zero)
                    }
                    guard current() else { throw GalleryError.expired }
                    player = movie
                    movie.defaultRate = speed
                    movie.playImmediately(atRate: speed)
                    try await monitor(movie, quality: active, stream: nil, loader: nil, hlsLoader: proxy,
                                      current: current, checkpoint: checkpoint)
                } else {
                    effectiveOffset = position
                    offset = position
                    let folder = try mediaDirectory()
                    directory = folder
                    let url = folder.appending(path: "play.mp4")
                    let request = try active.request(api: api, photo: remote, start: position)
                    let stream = MovieQueue(url: url)
                    stream.player.defaultRate = speed
                    engine = stream.player
                    playerRef.player = stream.player
                    queue = stream
                    // Join the producer before removing its file, including on a rapid switch.
                    async let download: Void = receive(stream, api: api, request: request, url: url, progress: progress, token: token)
                    try await monitor(stream.player, quality: active, stream: stream, loader: nil, hlsLoader: nil,
                                      current: current, checkpoint: checkpoint)
                    _ = await download
                }
            } else {
                let input: AVPlayerItem
                if !motion, active == .original, let id = item.local?.id,
                   let local = await PhoneMedia.player(id: id, allowNetwork: allowCloud, progress: { value in
                       Task { @MainActor in if token == attempt { cloudProgress = value } }
                   }) {
                    cloudProgress = nil
                    input = local
                } else if let api, let remote = item.remote, active == .original || motion || offline,
                          let file = try await OfflineFiles.shared.playbackFile(remote, api: api, offline: offline, motion: motion) {
                    input = AVPlayerItem(url: file)
                } else if let api, let remote = item.remote, !offline, current() {
                    if active == .original && !motion {
                        let loader = FilmLoader(api: api, photo: remote)
                        source = loader
                        input = AVPlayerItem(asset: loader.asset())
                    } else {
                        let folder = try mediaDirectory()
                        directory = folder
                        let file: URL
                        if motion {
                            file = try await store.motionCache.file(remote, api: api, directory: folder,
                                                                    progress: progress.report, current: current)
                        } else {
                            file = try await api.original(remote, motion: false, directory: folder, progress: progress.report)
                        }
                        input = AVPlayerItem(url: file)
                    }
                } else { throw TransferError.unavailable }
                guard current() else { throw GalleryError.expired }
                let movie = AVPlayer(playerItem: input)
                engine = movie
                playerRef.player = movie
                var endObserver: NSObjectProtocol?
                if motion, let onMotionFinished {
                    endObserver = NotificationCenter.default.addObserver(
                        forName: .AVPlayerItemDidPlayToEndTime,
                        object: input,
                        queue: .main
                    ) { _ in
                        Task { @MainActor in onMotionFinished() }
                    }
                }
                defer { if let endObserver { NotificationCenter.default.removeObserver(endObserver) } }
                if !motion && position > 0 {
                    await movie.seek(to: CMTime(seconds: position, preferredTimescale: 600),
                                     toleranceBefore: .zero, toleranceAfter: .zero)
                }
                guard current() else { throw GalleryError.expired }
                player = movie
                movie.defaultRate = speed
                movie.playImmediately(atRate: speed)
                try await monitor(movie, quality: active, stream: nil, loader: source, hlsLoader: nil,
                                  current: current, checkpoint: checkpoint)
            }
        } catch {
            guard token == attempt, !Task.isCancelled else { return }
            if let engine, player === engine {
                let time = engine.currentTime().seconds
                if time.isFinite, time > 0 { resumeAt = time + effectiveOffset }
                if PiPRegistry.shared.isActive(for: engine) { PiPRegistry.shared.stopAll() }
            }
            cloudProgress = nil
            if active == .download, api?.wifiOnly == true, (error as? URLError)?.code == .dataNotAllowed {
                errorMessage = "已开启仅在 Wi-Fi 下下载，请连接 Wi-Fi 后重试。"
            } else {
                errorMessage = error.localizedDescription + (item.remote == nil || motion || offline ? "" : " 可切换清晰度或选择下载播放。")
            }
            if let api, api.matchesAccess(store.api) { await store.handle(error, scope: api.session.scope) }
        }
    }

    private func receive(_ stream: MovieQueue, api: GalleryAPI, request: URLRequest, url: URL,
                         progress: ImageProgress, token: UUID) async {
        do {
            try await api.streamMovie(request, to: url, progress: { bytes, total in
                progress.update(bytes, total: total)
            }, playable: { final in
                guard !Task.isCancelled, token == attempt, api.permitsPlayback(with: store.api), !store.offline else { throw CancellationError() }
                try await stream.append(final: final)
                guard !Task.isCancelled, token == attempt, api.permitsPlayback(with: store.api), !store.offline else { throw CancellationError() }
                player = stream.player
                bufferedUntil = final ? nil : offset + stream.received
            })
        } catch { stream.failure = error }
    }

    private func monitor(_ movie: AVPlayer, quality: MovieQuality, stream: MovieQueue?, loader: FilmLoader?,
                         hlsLoader: HLSLocalProxy?, current: () -> Bool, checkpoint: () -> Void) async throws {
        var lastCheckpoint = ContinuousClock.now
        let startupDeadline = lastCheckpoint.advanced(by: .seconds(3))
        let shortSide = item.remote.flatMap { photo in photo.width.flatMap { width in photo.height.map { min(width, $0) } } }
        var lastTime = Double.nan
        var awaitingPlayback = !motion
        while true {
            guard current() else { throw GalleryError.expired }
            if let failure = stream?.failure ?? loader?.failure ?? hlsLoader?.failure { throw failure }
            if let hlsLoader, hlsLoader.needsRestart, scene == .active {
                let t = movie.currentTime().seconds
                if t.isFinite, t > 0 { resumeAt = max(0, t + offset) }
                attempt = UUID()
                return
            }
            if movie.currentItem?.status == .failed || movie.status == .failed {
                throw movie.currentItem?.error ?? movie.error ?? TransferError.unavailable
            }
            // A cancelled, inaccessible or unplayable selection must not evict
            // another window's PiP. Take over once, across all three sources.
            if awaitingPlayback, player === movie, movie.timeControlStatus == .playing,
               movie.currentItem?.status == .readyToPlay {
                awaitingPlayback = false
                if !PiPRegistry.shared.isActive(for: movie) { PiPRegistry.shared.stopAll() }
            }
            stream?.advance()
            let time = movie.currentTime().seconds
            let stalled = stream?.waitingForData == true || ((loader != nil || hlsLoader != nil) &&
                (movie.timeControlStatus == .waitingToPlayAtSpecifiedRate || (movie.rate > 0 && time == lastTime)))
            lastTime = time
            if stalled || buffering.waiting { buffering.sample(stalled: stalled, quality: quality, shortSide: shortSide) }
            if lastCheckpoint.duration(to: .now) >= .seconds(20) {
                checkpoint()
                lastCheckpoint = .now
            }
            let starting = awaitingPlayback && movie.currentItem != nil && ContinuousClock.now < startupDeadline
            try await Task.sleep(for: .milliseconds(starting ? 25 : 250))
        }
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
