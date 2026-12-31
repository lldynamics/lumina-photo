import AVKit
import SwiftUI

struct OfflinePage: View {
    @Environment(GalleryStore.self) var store
    @State private var albums = [SavedAlbum]()
    @State private var issue: String?
    private var center: DownloadCenter { store.downloads }
    @State private var deleting: SavedAlbum?

    private var totalOfflineBytes: Int64 {
        albums.reduce(Int64(0)) { $0 + $1.bytes }
    }
    private var totalOfflineItems: Int {
        Set(albums.flatMap { $0.entries.map(\.id) }).count
    }
    private var updatableLinks: [AlbumLink] {
        guard !store.offline else { return [] }
        let allLinks = store.albums + store.folders
        return albums.compactMap { saved in
            guard !center.hasAlbum(saved.source) else { return nil }
            return allLinks.first { $0.id == saved.source }
        }
    }

    var body: some View {
        List {
            if let api = store.api {
                if let issue { Text(issue).foregroundStyle(.secondary) }
                if let problem = center.issue { Text(problem).foregroundStyle(.red) }
                if !albums.isEmpty {
                    Section("离线占用总览") {
                        HStack(spacing: 14) {
                            VStack(alignment: .leading, spacing: 3) {
                                Text("已离线 \(totalOfflineItems) 项")
                                    .font(.headline).monospacedDigit()
                                Text("本机已占用 \(formatByteSize(totalOfflineBytes))")
                                    .font(.caption).foregroundStyle(.secondary).monospacedDigit()
                            }
                            Spacer()
                            if !updatableLinks.isEmpty {
                                Button("全部更新", systemImage: "arrow.clockwise") {
                                    for link in updatableLinks { center.add(link) }
                                }
                                .font(.subheadline.weight(.medium))
                                .buttonStyle(.bordered)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }
                Section {
                    Toggle("仅在 Wi-Fi 下下载", isOn: Binding(get: { center.wifiOnly }, set: { center.wifiOnly = $0 }))
                    if let blocked = center.blocked, center.outstanding > 0 { Text(blocked).foregroundStyle(.secondary) }
                    ExpiryNotice(session: api.session)
                } footer: {
                    Text("离开页面后继续。后台时间由系统安排。暂停后保留完整项目，继续时重新下载未完成的单项。")
                }
                Section {
                    NavigationLink {
                        TravelCheck().id(api.session.scope)
                    } label: {
                        Label("离线旅行包", systemImage: "suitcase.rolling")
                    }.accessibilityIdentifier("offline.travel")
                } footer: {
                    Text("出发前核对原件、设备空间和登录期限，补齐缺失的照片、视频和实况。")
                }
                if !center.jobs.isEmpty {
                    let hasActive = center.jobs.contains { !$0.committing && ($0.phase == .running || $0.phase == .waiting) }
                    let hasResumable = center.jobs.contains { !$0.committing && !$0.needsConfirmation && ($0.phase == .paused || $0.phase == .failed) }
                    let hasFinished = center.jobs.contains { $0.phase == .finished }
                    Section("下载任务") {
                        if center.jobs.count > 1 || hasFinished {
                            HStack(spacing: 10) {
                                if hasActive {
                                    Button("全部暂停") { center.pauseAll() }
                                }
                                if hasResumable {
                                    Button("全部继续") { center.resumeAll() }
                                }
                                Spacer(minLength: 0)
                                if hasFinished {
                                    Button("清除已完成") { center.clearFinished() }
                                        .foregroundStyle(.secondary)
                                }
                            }
                            .font(.subheadline)
                            .buttonStyle(.bordered)
                        }
                        ForEach(center.jobs) { job in DownloadRow(job: job, center: center) }
                    }
                }
                Section("已离线") {
                    if albums.isEmpty { Text("还没有离线副本").foregroundStyle(.secondary) }
                    ForEach(albums) { album in
                        NavigationLink {
                            SavedGrid(album: album, expires: api.session.expires)
                        } label: {
                            HStack(spacing: 12) {
                                if let first = album.entries.first {
                                    OfflineThumbView(
                                        url: album.directory.appending(path: String(first.id)).appending(path: "thumb"),
                                        cacheKey: "offline:\(album.id):\(first.id)",
                                        isVideo: first.video
                                    )
                                    .frame(width: 48, height: 48)
                                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                                }
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(album.title).font(.body.weight(.medium))
                                    Text(
                                        "\(album.entries.count) 项 · \(ByteCountFormatter.string(fromByteCount: album.bytes, countStyle: .file)) · \(album.date.formatted(date: .abbreviated, time: .omitted))"
                                    ).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }.swipeActions {
                            if !center.hasAlbum(album.source) {
                                Button("移除", role: .destructive) { deleting = album }
                                let allLinks = store.albums + store.folders
                                if let link = allLinks.first(where: { $0.id == album.source }) {
                                    Button("更新") { center.add(link) }.tint(.teal).disabled(store.offline)
                                }
                            }
                        }
                    }
                }
                Section {
                    if store.offline { Text("恢复连接后可以保存或更新相册") }
                    ForEach(store.albums) { link in
                        Button {
                            issue = nil
                            center.add(link)
                        } label: {
                            Label(
                                link.title,
                                systemImage: albums.contains { $0.source == link.id }
                                    ? "arrow.clockwise" : "arrow.down.circle")
                        }
                        .disabled(center.hasAlbum(link.id) || store.offline)
                    }
                } header: {
                    Text("保存 NAS 相册")
                } footer: {
                    Text("下载整本原件，包括视频与实况。更新时复用校验通过的项目，全部完成后才替换旧副本。左滑可移除，过期锁定，退出账号时清除。离线副本不会跟随 NAS 上的删除或权限变更即时更新。")
                }
            } else {
                ConnectPrompt()
            }
        }
        .navigationTitle("下载与离线")
        .task(id: store.offlineGeneration) { await reload() }
        .galleryToast(Binding(get: { center.toast }, set: { center.toast = $0 }))
        .alert(
            "移除本机离线副本？",
            isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
            presenting: deleting
        ) { album in
            Button("移除", role: .destructive) {
                Task {
                    if let scope = store.visibleScope {
                        do {
                            try await OfflineFiles.shared.remove(album, scope: scope)
                            await store.reloadOffline()
                        } catch { issue = error.localizedDescription }
                    }
                }
            }
            Button("取消", role: .cancel) {}
        }
    }

    func reload() async {
        guard let scope = store.visibleScope else { albums = []; return }
        do { albums = try await OfflineFiles.shared.list(scope) } catch {
            issue = error.localizedDescription
        }
    }
}

private struct OfflineThumbView: View {
    let url: URL
    let cacheKey: String
    let isVideo: Bool
    @State private var image: UIImage?

    private var shown: UIImage? {
        image ?? ThumbnailMemoryCache.shared.image(for: cacheKey)
    }

    var body: some View {
        ZStack {
            if let shown {
                Color.clear.overlay { Image(uiImage: shown).resizable().scaledToFill() }.clipped()
            } else {
                Color(uiColor: .secondarySystemFill)
                    .overlay {
                        Image(systemName: isVideo ? "film" : "photo")
                            .foregroundStyle(.tertiary)
                    }
            }
        }
        .task(id: cacheKey) {
            if let hit = ThumbnailMemoryCache.shared.image(for: cacheKey) {
                image = hit
                return
            }
            let fileURL = url
            let decoded = await Task.detached(priority: .userInitiated) { () -> UIImage? in
                guard let img = UIImage(contentsOfFile: fileURL.path) else { return nil }
                return img.preparingForDisplay() ?? img
            }.value
            if let decoded, !Task.isCancelled {
                ThumbnailMemoryCache.shared.insert(decoded, for: cacheKey)
                image = decoded
            }
        }
    }
}

private struct SavedGrid: View {
    let album: SavedAlbum
    let expires: Date
    @State private var selectedIndex: Int?
    @AppStorage("gallery.appearance") private var appearance = AppearanceMode.system
    @AppStorage("gallery.tileSpacing") private var spacingStyle = GridSpacingStyle.standard
    @AppStorage("gallery.tileRadius") private var cornerStyle = TileCornerStyle.sharp

    private struct PagerLaunch: Identifiable {
        let id: Int
    }

    func directory(_ entry: SavedAlbum.Entry) -> URL {
        album.directory.appending(path: String(entry.id))
    }

    var body: some View {
        let gap = spacingStyle.points
        ScrollView {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 104), spacing: gap)], spacing: gap) {
                ForEach(Array(album.entries.enumerated()), id: \.element.id) { index, entry in
                    Button {
                        if Date() < expires { selectedIndex = index }
                    } label: {
                        Color.clear.aspectRatio(1, contentMode: .fit)
                            .overlay {
                                OfflineThumbView(
                                    url: directory(entry).appending(path: "thumb"),
                                    cacheKey: "offline:\(album.id):\(entry.id)",
                                    isVideo: entry.video
                                )
                            }
                            .clipShape(RoundedRectangle(cornerRadius: cornerStyle.radius, style: .continuous))
                            .overlay(alignment: .bottomTrailing) {
                                if entry.video || entry.motion != nil {
                                    Image(systemName: entry.video ? "play.fill" : "livephoto")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(.white)
                                        .shadow(radius: 2)
                                        .padding(6)
                                }
                            }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("离线项目 \(index + 1) / \(album.entries.count)")
                }
            }
        }
        .background(appearance.isOLED ? Color.black : Color.clear)
        .navigationTitle(album.title)
        .fullScreenCover(item: Binding<PagerLaunch?>(
            get: { selectedIndex.map(PagerLaunch.init) },
            set: { if $0 == nil { selectedIndex = nil } }
        )) { launch in
            SavedAlbumPager(album: album, startIndex: launch.id, expires: expires) {
                selectedIndex = nil
            }
        }
    }
}

private struct SavedAlbumPager: View {
    @Environment(\.scenePhase) private var scene
    let expires: Date
    let album: SavedAlbum
    let onClose: () -> Void
    @State private var index: Int
    @State private var playingMotion = false
    @State private var chrome = true

    init(album: SavedAlbum, startIndex: Int, expires: Date, onClose: @escaping () -> Void) {
        self.album = album
        self.expires = expires
        self.onClose = onClose
        _index = State(initialValue: max(0, min(album.entries.count - 1, startIndex)))
    }

    private var current: SavedAlbum.Entry? {
        album.entries.indices.contains(index) ? album.entries[index] : nil
    }

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black.ignoresSafeArea()
                TabView(selection: $index) {
                    ForEach(max(0, index - 2)..<min(album.entries.count, index + 3), id: \.self) { i in
                        let entry = album.entries[i]
                        SavedPageSlide(
                            folder: album.directory.appending(path: String(entry.id)),
                            entry: entry,
                            expires: expires,
                            active: i == index,
                            playingMotion: i == index && playingMotion,
                            tapped: { withAnimation(.easeInOut(duration: 0.2)) { chrome.toggle() } },
                            onMotionFinished: { playingMotion = false }
                        )
                        .tag(i)
                    }
                }
                .tabViewStyle(.page(indexDisplayMode: .never))
            }
            .onChange(of: index) { _, _ in playingMotion = false }
            .task(id: expires) {
                do { try await Task.sleep(for: .seconds(max(0, expires.timeIntervalSinceNow))) }
                catch { return }
                onClose()
            }
            .onChange(of: scene) { _, state in if state == .active && Date() >= expires { onClose() } }
            .navigationTitle("\(index + 1) / \(album.entries.count)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(chrome ? .visible : .hidden, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("完成") { onClose() }
                }
                if let current, current.motion != nil {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(playingMotion ? "停止实况" : "播放实况",
                               systemImage: playingMotion ? "stop.circle" : "livephoto") {
                            playingMotion.toggle()
                        }
                    }
                }
            }
        }
        .preferredColorScheme(.dark)
        .tint(Color(red: 0.29, green: 0.85, blue: 0.8))
    }
}

private struct SavedPageSlide: View {
    let folder: URL
    let entry: SavedAlbum.Entry
    let expires: Date
    let active: Bool
    let playingMotion: Bool
    let tapped: () -> Void
    var onMotionFinished: () -> Void = {}
    @AppStorage("gallery.hdrDisplay") private var hdrDisplay = true
    @State private var player: AVPlayer?
    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        Group {
            if let player, active {
                if playingMotion {
                    VideoPlayer(player: player)
                } else {
                    SystemMovie(player: player, expires: expires)
                }
            } else if let image {
                ZoomImage(image: image, tapped: tapped, zoomChanged: { _ in },
                          enableLiveText: !entry.video && active, hdrDisplay: hdrDisplay)
            } else if failed {
                ContentUnavailableView("无法显示此格式", systemImage: "photo")
            } else {
                ProgressView()
            }
        }
        .task(id: "\(entry.id)-\(playingMotion)-\(active)") {
            if !active {
                player?.pause()
                player = nil
                return
            }
            if playingMotion, let motion = entry.motion {
                let item = AVPlayerItem(url: folder.appending(path: motion))
                let p = AVPlayer(playerItem: item)
                player = p
                let endToken = NotificationCenter.default.addObserver(
                    forName: .AVPlayerItemDidPlayToEndTime,
                    object: item,
                    queue: .main
                ) { _ in
                    Task { @MainActor in onMotionFinished() }
                }
                defer { NotificationCenter.default.removeObserver(endToken) }
                p.play()
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(60))
                }
                return
            }
            if entry.video {
                let audioOwner = await MovieAudioSession.shared.acquire()
                guard !Task.isCancelled, Date() < expires else {
                    MovieAudioSession.shared.release(audioOwner)
                    return
                }
                PiPRegistry.shared.stopAll()
                let p = AVPlayer(url: folder.appending(path: entry.original))
                player = p
                defer {
                    if Date() < expires && PiPRegistry.shared.isActive(for: p) {
                        PiPRegistry.shared.registerCleanup(for: p) {
                            p.pause()
                            MovieAudioSession.shared.release(audioOwner)
                        }
                    } else {
                        p.pause()
                        MovieAudioSession.shared.release(audioOwner)
                    }
                }
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(60))
                }
                return
            }
            player?.pause()
            player = nil
            if image == nil {
                let path = folder.appending(path: entry.original)
                let isAnimatedExt = ["gif", "webp"].contains(path.pathExtension.lowercased())
                let loaded = await Task.detached(priority: .userInitiated) { () -> UIImage? in
                    if isAnimatedExt, let src = CGImageSourceCreateWithURL(path as CFURL, nil),
                       CGImageSourceGetCount(src) > 1,
                       let anim = ThumbnailMemoryCache.decodeAnimated(source: src) {
                        return anim
                    }
                    var cfg = UIImageReader.Configuration()
                    cfg.prefersHighDynamicRange = true
                    if let hdr = UIImageReader(configuration: cfg).image(contentsOf: path),
                       hdr.size.width > 0 && hdr.size.height > 0 {
                        return hdr
                    }
                    return UIImage(contentsOfFile: path.path)
                }.value
                if !Task.isCancelled {
                    image = loaded
                    failed = loaded == nil
                }
            }
        }
        .onDisappear {
            if !PiPRegistry.shared.isActive(for: player) {
                player?.pause()
                player = nil
            }
        }
    }
}
