import SwiftUI

extension GalleryStore {
    private func newsKey(_ scope: UUID, _ album: Int) -> String { "family.read.\(scope.uuidString).\(album)" }

    func refreshFamilyNews() async {
        struct Feed: Decodable {
            struct Update: Decodable { let album: Int, latest: Int }
            let updates: [Update]
        }
        guard let api, !offline else { return }
        let scope = api.session.scope
        do {
            let result: Feed = try await api.get("family/updates")
            guard !Task.isCancelled, visibleScope == scope else { return }
            var news = [Int: Int]()
            for update in result.updates where update.latest > UserDefaults.standard.integer(forKey: newsKey(scope, update.album)) {
                news[update.album] = update.latest
            }
            familyNews = news
        } catch {
            if visibleScope == scope, !Task.isCancelled {
                familyNews = [:]
                await handle(error, scope: scope)
            }
        }
    }

    func acknowledgeFamily(_ id: Int, scope: UUID) {
        guard scope == visibleScope, let latest = familyNews.removeValue(forKey: id) else { return }
        UserDefaults.standard.set(latest, forKey: newsKey(scope, id))
    }
}

// Short-lived thumbnails for membership-gated feeds and face crops. Keep them out of the disk cache.
struct NASArtwork: View {
    @Environment(GalleryStore.self) private var store
    let path: String
    var fit = false
    @State private var image: UIImage?
    var body: some View {
        Rectangle().fill(.quaternary).overlay {
            if let image {
                Image(uiImage: image).resizable().aspectRatio(contentMode: fit ? .fit : .fill)
            } else { Image(systemName: "photo").foregroundStyle(.secondary) }
        }.clipped().task(id: path) {
            image = nil
            guard let api = store.api else { return }
            do {
                let req = try api.session.request(path)
                let (data, response) = try await GalleryTransport.shared.data(for: req)
                guard !Task.isCancelled, api.session.scope == store.visibleScope,
                      (response as? HTTPURLResponse)?.statusCode == 200, response.mimeType?.hasPrefix("image/") == true else { return }
                image = UIImage(data: data)
            } catch { return }
        }
    }
}

struct FamilyMoments: View {
    @Environment(GalleryStore.self) private var store
    let album: FamilyCatalog.Album
    var body: some View {
        ScrollView {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 106), spacing: 3)], spacing: 3) {
                ForEach(album.ids, id: \.self) { id in
                    NavigationLink {
                        FamilyActivity(album: album, mediaId: id)
                    } label: {
                        NASArtwork(path: "media/\(id)/thumb/sm").aspectRatio(1, contentMode: .fit)
                            .overlay(alignment: .bottomLeading) {
                                if id == (store.familyCovers[album.id] ?? album.coverId) {
                                    Text("封面").font(.caption.bold()).padding(5).foregroundStyle(.white)
                                        .background(.black.opacity(0.6), in: Capsule()).padding(5)
                                }
                            }
                    }.accessibilityLabel("互动照片 \(id)")
                }
            }
        }.navigationTitle("照片互动")
    }
}

struct FamilyActivity: View {
    private struct Activity: Decodable {
        struct Event: Decodable, Identifiable {
            let id: Int, mediaId: Int, created: Double, mine: Bool
            let kind: String, author: String, message: String?
            var title: String {
                switch kind {
                case "like": "赞了照片"
                case "cover": "设置了共享封面"
                case "comment": "评论了照片"
                default: "添加了照片"
                }
            }
        }
        let events: [Event], more: Bool, likes: Int, liked: Bool
    }
    private struct Command: Encodable { let kind: String, mediaId: Int, message: String? }
    @Environment(GalleryStore.self) private var store
    let album: FamilyCatalog.Album
    var mediaId: Int?
    @State private var feed: Activity?
    @State private var events = [Activity.Event]()
    @State private var message = ""
    @State private var issue: String?
    @State private var busy = false
    private var cover: Bool { mediaId != nil && mediaId == (store.familyCovers[album.id] ?? album.coverId) }
    private var canAdd: Bool { album.role != "read" }
    private var path: String { "family/\(album.id)/activity" }

    var body: some View {
        List {
            if let issue { Text(issue).foregroundStyle(.secondary) }
            if let id = mediaId, let feed {
                Section {
                    NavigationLink {
                        AlbumPhotos(link: AlbumLink(id: "family\(album.id)-\(id)", title: album.name,
                                                    count: 1, symbol: "photo", ids: [id]))
                    } label: {
                        NASArtwork(path: "media/\(id)/thumb/lg", fit: true).frame(height: 238)
                            .clipShape(.rect(cornerRadius: 14))
                    }
                    HStack {
                        Button("\(feed.likes) 人点赞", systemImage: feed.liked ? "heart.fill" : "heart") {
                            Task { await load(action: feed.liked ? "unlike" : "like") }
                        }.disabled(!canAdd)
                        Spacer()
                        if album.role == "owner" {
                            Button(cover ? "已设为封面" : "设为封面", systemImage: "photo.on.rectangle") {
                                Task { await load(action: "cover") }
                            }.disabled(cover)
                        }
                    }.buttonStyle(.borderless)
                    if canAdd {
                        HStack {
                            TextField("写评论", text: $message, axis: .vertical).lineLimit(1...5)
                            Button("发送") { Task { await load(action: "comment") } }
                                .disabled(message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || message.utf16.count > 500)
                        }
                        if message.utf16.count > 500 { Text("评论最多 500 字").font(.caption).foregroundStyle(.red) }
                    }
                }
            }
            if events.isEmpty && !busy && feed != nil {
                ContentUnavailableView("暂无动态", systemImage: "text.bubble", description: Text("添加照片、点赞或写下第一条评论。"))
            }
            ForEach(events) { event in
                if mediaId == nil {
                    NavigationLink {
                        FamilyActivity(album: album, mediaId: event.mediaId)
                    } label: {
                        HStack {
                            NASArtwork(path: "media/\(event.mediaId)/thumb/sm")
                                .frame(width: 56, height: 56).clipShape(.rect(cornerRadius: 9))
                            row(event)
                        }
                    }
                } else { row(event) }
            }
            if busy { ProgressView() }
            if feed?.more == true { Button("更早动态") { Task { await load(next: true) } } }
        }
        .navigationTitle(mediaId == nil ? "成员动态" : "照片互动")
        .disabled(busy)
        .task { await load() }
        .refreshable { await load() }
    }

    private func row(_ event: Activity.Event) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text((event.mine ? "我" : event.author) + " " + event.title).font(.subheadline.weight(.medium))
            if let text = event.message { Text(verbatim: text) }
            Text(Date(timeIntervalSince1970: event.created / 1000), style: .relative)
                .font(.caption).foregroundStyle(.secondary)
        }.padding(.vertical, 4)
    }

    private func load(action: String? = nil, next: Bool = false) async {
        guard !busy, let api = store.api else { return }
        busy = true
        issue = nil
        defer { busy = false }
        do {
            var query = [String: String]()
            if let mediaId {
                query["mediaId"] = String(mediaId)
                if let action {
                    let command = Command(kind: action, mediaId: mediaId, message: action == "comment" ? message : nil)
                    _ = try await api.mutate(path, command)
                    if action == "comment" { message = "" }
                    if action == "cover", store.visibleScope == api.session.scope { store.familyCovers[album.id] = mediaId }
                }
            }
            if next, let last = events.last { query["before"] = String(last.id) }
            let result: Activity = try await api.get(path, query)
            guard store.visibleScope == api.session.scope else { return }
            feed = result
            events = next ? events + result.events : result.events
        } catch {
            guard !Task.isCancelled else { return }
            events = []
            feed = nil
            issue = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }
}
