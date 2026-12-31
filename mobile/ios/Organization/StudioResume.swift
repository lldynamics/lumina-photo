import SwiftUI
import UniformTypeIdentifiers

private struct StudioDocument: FileDocument {
    static var readableContentTypes: [UTType] { [.json] }
    let data: Data
    init(_ data: Data) { self.data = data }
    init(configuration: ReadConfiguration) throws {
        guard let data = configuration.file.regularFileContents, data.count <= StudioPlan.limit else {
            throw StudioFailure.invalidPlan
        }
        self.data = data
    }
    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        FileWrapper(regularFileWithContents: data)
    }
}

struct StudioSnapshot: Sendable {
    var history = StudioHistory()
    var movies = [MovieRecord]()
    var partial = false
    var assets = [StudioReference: GalleryItem]()

    static func resolve(_ references: [StudioReference], local: [LocalPhoto], remote: [RemotePhoto],
                        saved: [Int: RemotePhoto], scope: UUID?) async -> [StudioReference: GalleryItem] {
        guard !references.isEmpty else { return [:] }
        let wanted = Set(references.compactMap(\.local))
        let localItems = Dictionary(local.lazy.filter { wanted.contains($0.id) }.map { ($0.id, $0) },
                                    uniquingKeysWith: { a, _ in a })
        var library = saved
        for item in remote { library[item.id] = item }
        var found = [StudioReference: GalleryItem]()
        for reference in references {
            found[reference] = reference.resolve(local: localItems, remote: library, scope: scope)
        }
        return found
    }

    static func load(scope: UUID?, remember: Bool, local: [LocalPhoto], remote: [RemotePhoto],
                     saved: [Int: RemotePhoto]) async throws -> Self {
        let history = remember ? try await StudioArchive.shared.history(scope) : StudioHistory()
        let (movies, partial) = try await StudioArchive.shared.visibleList(scope)
        let refs = history.viewed + history.edited + movies.compactMap { $0.settings.slides.first }
        let assets = await resolve(refs, local: local, remote: remote, saved: saved, scope: scope)
        return Self(history: history, movies: movies, partial: partial, assets: assets)
    }
}

private struct RestoredMovie: Identifiable {
    let story: SmartStory
    let draft: StoryDraft
    let music: ShareBatch?
    var id: UUID { draft.id }
}

private struct ResumeEditor: View {
    let story: SmartStory
    @State private var draft: StoryDraft
    @State private var music: ShareBatch?

    init(_ value: RestoredMovie) {
        story = value.story
        _draft = State(initialValue: value.draft)
        _music = State(initialValue: value.music)
    }
    var body: some View { StoryExportPage(story: story, draft: $draft, musicFile: $music) }
}

struct StudioResume: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dynamicTypeSize) private var type
    let module: ExploreModule
    let snapshot: StudioSnapshot
    @State private var viewer: ViewerSelection?
    @State private var editor: GalleryItem?
    @State private var movie: RestoredMovie?
    @State private var opening: UUID?
    @State private var removing: MovieRecord?
    @State private var exporting: MovieRecord?
    @State private var document: StudioDocument?
    @State private var saveDocument = false
    @State private var importing = false
    @State private var incoming: StudioPlan?
    @State private var importScope: UUID?
    @State private var fileBusy = false
    @State private var issue: String?
    @State private var loading = false
    @State private var extra = [StudioReference: GalleryItem]()
    private var editing: Bool { module == .edits }
    private var refs: [StudioReference] { editing ? snapshot.history.edited : snapshot.history.viewed }
    private var items: [GalleryItem] { refs.compactMap { snapshot.assets[$0] ?? extra[$0] } }
    private var side: CGFloat { type.isAccessibilitySize ? 146 : 104 }

    private func current(_ access: GalleryAPI?) -> Bool {
        guard !Task.isCancelled else { return false }
        guard let access else { return store.api == nil }
        return access.unlockCookie == nil && !access.session.isLocked && access.matchesAccess(store.api)
    }

    @ViewBuilder var body: some View {
        if store.api?.unlockCookie != nil {
            Text("请先锁定隐私文件夹，再打开最近项目或恢复草稿。")
                .font(.footnote).foregroundStyle(.secondary)
        } else if module == .drafts {
            drafts
            if snapshot.partial { Text(StudioFailure.unreadable.localizedDescription).font(.footnote).foregroundStyle(.orange) }
        } else if !items.isEmpty || refs.contains(where: { $0.remote != nil }) {
            recent
        }
    }

    private var recent: some View {
        let photos = items
        return VStack(alignment: .leading, spacing: GalleryStyle.gutter) {
            Text(module.rawValue).galleryHeading()
            if !photos.isEmpty {
                ScrollView(.horizontal) {
                    LazyHStack(spacing: 8) {
                        ForEach(photos) { item in
                            Button {
                                if editing { editor = item }
                                else if let index = photos.firstIndex(where: { $0.id == item.id }) {
                                    viewer = ViewerSelection(id: item.id, items: photos, index: index)
                                }
                            } label: {
                                GalleryImage(item: item).frame(width: side, height: side).clipped()
                                    .clipShape(.rect(cornerRadius: GalleryStyle.gutter))
                                    .overlay(alignment: .bottomTrailing) {
                                        if item.video { Image(systemName: "play.fill").font(.caption).foregroundStyle(.white)
                                            .padding(6).background(.black.opacity(0.55), in: .circle).padding(6) }
                                    }
                            }.buttonStyle(.plain)
                                .accessibilityLabel((editing ? "继续编辑 " : item.video ? "打开视频 " : "查看照片 ") + item.date.wallLabel(.day))
                        }
                    }
                }.scrollIndicators(.hidden)
            }
            if refs.contains(where: { $0.remote != nil && snapshot.assets[$0] == nil && extra[$0] == nil }) {
                Button("载入最近的 NAS 项目", systemImage: "arrow.down.circle") {
                    loading = true
                    Task {
                        defer { loading = false }
                        do {
                            extra = try await lookup(refs, required: refs)
                            if items.count < refs.count { issue = "部分原件已变更或不再可用。" }
                            else { issue = nil }
                        } catch { issue = error.localizedDescription }
                    }
                }.disabled(loading || store.offline)
            }
            if let issue { Text(issue).font(.footnote).foregroundStyle(.secondary) }
        }
        .fullScreenCover(item: $viewer) { GalleryViewer(selection: $0) { _ in } }
        .fullScreenCover(item: $editor) { PhotoStudio(item: $0) }
        .onChange(of: store.revision) { _, _ in extra = [:] }
        .onChange(of: store.status) { _, _ in viewer = nil; editor = nil; extra = [:] }
    }

    private var drafts: some View {
        VStack(alignment: .leading, spacing: GalleryStyle.gutter) {
            HStack {
                if !snapshot.movies.isEmpty {
                    Text(module.rawValue).galleryHeading()
                    Spacer()
                }
                Button("恢复编辑方案", systemImage: "doc.badge.arrow.up") {
                    importScope = store.visibleScope
                    importing = true
                }.font(.subheadline).accessibilityIdentifier("movie.restorePlan")
                if fileBusy { ProgressView() }
            }
            if !snapshot.movies.isEmpty { projectStrip }
            if let issue { Text(issue).font(.footnote).foregroundStyle(.secondary) }
        }
        .disabled(fileBusy)
        .fileExporter(isPresented: $saveDocument, document: document, contentType: .json,
                      defaultFilename: "Lumina-回忆方案") { result in
            document = nil
            if case .failure(let error) = result { fileError(error) }
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.json]) { result in
            do { readPlan(try result.get()) } catch { fileError(error) }
        }
        .confirmationDialog("将编辑方案保存到文件？", isPresented: Binding(
            get: { exporting != nil }, set: { if !$0 { exporting = nil } }
        ), titleVisibility: .visible, presenting: exporting) { item in
            Button("选择保存位置") { exportPlan(item) }
            Button("取消", role: .cancel) {}
        } message: { item in
            Text("文件包含标题、照片标识、顺序和制作参数，不含照片和配乐。请妥善保存，恢复时需访问原照片。" +
                 (item.deviceOnly ? "" : "请使用同一 NAS 账号恢复。"))
        }
        .confirmationDialog("将编辑方案恢复为新草稿？", isPresented: Binding(
            get: { incoming != nil }, set: { if !$0 { incoming = nil } }
        ), titleVisibility: .visible, presenting: incoming) { plan in
            Button("核对照片并新建草稿") { restorePlan(plan) }
            Button("取消", role: .cancel) {}
        } message: { plan in
            Text("「\(plan.project.title)」· \(plan.project.settings.slides.count) 张。不会替换已有草稿。" +
                 (plan.project.deviceOnly ? "" : "需要联网核对 NAS 照片。") +
                 (plan.project.settings.sound == "自选音频" ? "请重新选择原配乐文件。" : ""))
        }
        .onChange(of: store.api?.unlockEpoch) { _, _ in
            document = nil; saveDocument = false; exporting = nil; incoming = nil
            importing = false; removing = nil; movie = nil; issue = nil
        }
    }

    private var projectStrip: some View {
        ScrollView(.horizontal) {
            LazyHStack(spacing: GalleryStyle.gutter) {
                ForEach(snapshot.movies) { item in
                    VStack(alignment: .leading, spacing: 6) {
                        Button { open(item) } label: {
                            CoverArt(item: item.settings.slides.first.flatMap { snapshot.assets[$0] },
                                     title: item.title, subtitle: "\(item.deviceOnly ? "本机" : "账号") · \(item.settings.slides.count) 张 · \(item.duration) 秒",
                                     symbol: "film.stack", ratio: 1.85)
                        }.buttonStyle(.plain).disabled(opening != nil)
                            .accessibilityHint("继续编辑回忆草稿")
                        HStack {
                            if opening == item.id { ProgressView() }
                            else { Button("继续制作") { open(item) }.disabled(opening != nil) }
                            Spacer()
                            Menu {
                                Button("导出编辑方案到文件", systemImage: "square.and.arrow.up") { exporting = item }
                                Button("保存编辑方案副本", systemImage: "doc.on.doc") {
                                    let scope = store.visibleScope
                                    Task {
                                        do {
                                            try await StudioArchive.shared.duplicate(item, account: scope)
                                            store.studioGeneration += 1
                                        } catch { issue = error.localizedDescription }
                                    }
                                }
                                Button("删除草稿", systemImage: "trash", role: .destructive) { removing = item }
                            } label: {
                                Image(systemName: "ellipsis.circle").frame(width: 44, height: 44)
                            }.disabled(opening != nil).accessibilityLabel(item.title + "的草稿操作")
                        }.font(.subheadline.weight(.medium))
                    }.frame(width: type.isAccessibilitySize ? 306 : 238)
                }
            }
        }.scrollIndicators(.hidden)
        .sheet(item: $movie) { ResumeEditor($0) }
        .confirmationDialog("只删除本机草稿和随附配乐，原始照片与已导出的视频都会保留。",
                            isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                            titleVisibility: .visible, presenting: removing) { project in
            Button("删除「\(project.title)」草稿", role: .destructive) {
                let scope = store.visibleScope
                Task {
                    do {
                        try await StudioArchive.shared.delete(project.id, scope: project.storageScope(scope))
                        store.studioGeneration += 1
                    } catch { issue = error.localizedDescription }
                }
            }
        }
        .onChange(of: store.status) { _, _ in movie = nil }
    }

    private func fileError(_ error: Error) {
        if (error as? CocoaError)?.code != .userCancelled { issue = error.localizedDescription }
    }

    private func exportPlan(_ item: MovieRecord) {
        let access = store.api, session = access?.session
        guard current(access) else { return }
        fileBusy = true
        issue = nil
        Task {
            defer { fileBusy = false }
            do {
                let bytes = try await StudioArchive.shared.exportPlan(item, session: session)
                guard current(access) else { return }
                document = StudioDocument(bytes)
                saveDocument = true
            } catch { fileError(error) }
        }
    }

    private func readPlan(_ url: URL) {
        let access = store.api, session = access?.session
        guard current(access), importScope == session?.scope else { return }
        fileBusy = true
        issue = nil
        Task {
            defer { fileBusy = false }
            do {
                let plan = try await Task.detached(priority: .userInitiated) {
                    try StudioPlan.read(url, session: session)
                }.value
                guard current(access) else { return }
                incoming = plan
            } catch { fileError(error) }
        }
    }

    private func restorePlan(_ plan: StudioPlan) {
        let access = store.api, session = access?.session
        guard current(access), importScope == session?.scope else { return }
        fileBusy = true
        issue = nil
        Task {
            defer { fileBusy = false }
            do {
                let refs = plan.project.settings.slides
                let assets = try await lookup(refs, required: refs, fresh: !plan.project.deviceOnly)
                guard current(access) else { return }
                try await StudioArchive.shared.restorePlan(plan, assets: assets, session: session)
                guard current(access) else { return }
                store.studioGeneration += 1
                issue = "已恢复为新草稿，原有草稿和照片均已保留。"
            } catch { fileError(error) }
        }
    }

    private func lookup(_ options: [StudioReference], required: [StudioReference], fresh: Bool = false) async throws -> [StudioReference: GalleryItem] {
        let scope = store.visibleScope, access = store.api
        guard current(access) else { throw GalleryError.access }
        let generation = store.localGeneration
        if fresh && (store.offline || store.api == nil) { throw GalleryError.access }
        var assets = await StudioSnapshot.resolve(options, local: store.local, remote: fresh ? [] : store.remote,
                                                  saved: fresh ? [:] : store.savedOriginals, scope: scope)
        let missing = required.filter { assets[$0] == nil }.compactMap(\.remote)
        guard current(access) else { throw CancellationError() }
        if let api = access, scope == api.session.scope, !store.offline, !missing.isEmpty {
            do {
                var page = GalleryPage(ids: missing, filter: [:])
                var photos = [RemotePhoto]()
                while page.remaining > 0 {
                    try Task.checkCancellation()
                    photos += try await api.items(page)
                    guard current(access) else { throw CancellationError() }
                    page.cursor += page.next.count
                }
                assets.merge(await StudioSnapshot.resolve(required, local: [], remote: photos, saved: [:], scope: scope)) { a, _ in a }
            } catch {
                if current(access) { await store.handle(error, scope: api.session.scope) }
                throw error
            }
        }
        guard current(access), generation == store.localGeneration && scope == store.visibleScope else { throw GalleryError.access }
        return assets
    }

    private func open(_ item: MovieRecord) {
        let scope = store.visibleScope, access = store.api
        guard current(access) else { return }
        opening = item.id
        issue = nil
        Task {
            defer { opening = nil }
            do {
                let assets = try await lookup(item.choices + item.settings.slides, required: item.settings.slides)
                guard current(access) else { return }
                let (original, options) = try item.restore(assets)
                var draft = original
                var music: ShareBatch?
                if draft.trackID != nil {
                    let copy = try ShareBatch()
                    do {
                        if let file = try await StudioArchive.shared.copyMusic(item.id, scope: item.storageScope(scope), into: copy.directory) {
                            copy.files = [file]
                            music = copy
                        }
                    } catch StudioFailure.audio { draft.trackID = nil }
                }
                guard current(access), scope == store.visibleScope, opening == item.id else { return }
                let story = SmartStory(id: item.id.uuidString, title: item.title, subtitle: "本机草稿", items: options)
                movie = RestoredMovie(story: story, draft: draft, music: music)
            } catch { issue = error.localizedDescription }
        }
    }
}
