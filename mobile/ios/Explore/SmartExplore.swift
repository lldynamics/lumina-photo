import SwiftUI

struct SmartExplore: View {
    let albumYears: [AlbumLink]
    let categories: [AlbumLink]
    @AppStorage("explore.sections") private var order = ""
    @AppStorage("explore.hidden") private var hidden = ""
    @AppStorage("explore.pins") private var pins = ""
    @AppStorage("explore.remember") private var remember = true
    @State private var studio = StudioSnapshot()
    private var layout: ExploreLayout { .init(order: order, hiding: hidden, pins: pins) }
    @Environment(GalleryStore.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Namespace private var storyZoom
    @State private var stories = [SmartStory]()
    @State private var playing: SmartStory?
    @State private var showingMap = false
    @State private var showingTopics = false
    @State private var places = [MapPin]()
    @State private var years = [SmartStory]()
    @State private var day = Calendar.current.startOfDay(for:Date())
    private var index: VisionIndex { store.intelligence }

    var body: some View {
        VStack(alignment: .leading, spacing: GalleryStyle.inset) {
            ForEach(layout.visible) { section in
                switch section {
                case .viewed, .edits, .drafts:
                    StudioResume(module: section, snapshot: studio)
                case .featured: featured
                case .travel:
                    LibraryShortcuts(links: [.year, .travel])
                    if !places.isEmpty { Footprint(places: places) { showingMap = true } }
                    else {
                        Button { showingMap = true } label: {
                            shortcut("地图相册", "map.fill", "按地点浏览", .teal)
                        }.buttonStyle(.plain)
                    }
                case .ai: topics
                case .people:
                    HStack(spacing: 10) {
                        NavigationLink { InsightPanel() } label: {
                            shortcut("文字与画质", "text.viewfinder", "识别文字与画质", .indigo)
                        }
                        NavigationLink { PeoplePage() } label: {
                            shortcut("人物管理", "person.2.crop.square.stack", "整理与合并人物", .orange)
                        }
                    }.buttonStyle(.plain)
                    PortraitStrip()
                default:
                    ExploreCollection(module: section, years: albumYears, categories: categories)
                }
            }
        }
        .task(id: "\(store.tab == .discover)-\(store.studioGeneration)-\(store.revision)-\(store.offlineGeneration)-\(remember)") {
            guard store.tab == .discover else { return }
            let scope = store.visibleScope
            do {
                let value = try await StudioSnapshot.load(scope: scope, remember: remember, local: store.local,
                                                          remote: store.remote, saved: store.savedOriginals)
                if !Task.isCancelled && scope == store.visibleScope { studio = value }
            } catch { if !Task.isCancelled { store.studioIssue = "暂时无法读取最近记录或回忆草稿。" } }
        }
        .onReceive(NotificationCenter.default.publisher(for:.NSCalendarDayChanged)) { _ in day = Calendar.current.startOfDay(for:Date()) }
        .task(id: "\(store.tab == .discover)-\(day)-\(store.revision)") {
            guard store.tab == .discover else { return }
            let output = await Task.detached { [local = store.local, remote = store.remote] in
                let rows = GalleryItem.merged(local: local, remote: remote)
                let stories = SmartStory.make(rows)
                let anniversary = stories.first { $0.id == "anniversary" }?.items ?? []
                let groups = Dictionary(grouping:anniversary) { Calendar.current.component(.year,from:$0.date) }
                let years = groups.keys.sorted(by:>).map { year in
                    SmartStory(id:"anniversary-\(year)",title:"\(year) 年",subtitle:"往年今日",items:groups[year] ?? [])
                }
                return (stories,MapResult.local(local,bounds:.world,zoom:2).pins,years)
            }.value
            guard !Task.isCancelled else { return }
            stories = output.0
            places = output.1
            years = output.2
            if store.pendingMemoriesOpen {
                store.pendingMemoriesOpen = false
                if playing == nil, let memory = output.0.first(where: { $0.id == "anniversary" }) ?? output.0.first {
                    playing = memory
                }
            }
            #if targetEnvironment(simulator)
            if ["story","movie"].contains(ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"] ?? ""), playing == nil {
                playing = stories.first
            }
            #endif
        }
        .onChange(of: store.pendingMemoriesOpen, initial: true) { _, pending in
            guard pending, !stories.isEmpty else { return }
            store.pendingMemoriesOpen = false
            if playing == nil, let memory = stories.first(where: { $0.id == "anniversary" }) ?? stories.first {
                playing = memory
            }
        }
        .onChange(of: store.status) { _, _ in playing = nil; stories = []; studio = StudioSnapshot() }
        .fullScreenCover(item: $playing) { story in
            if #available(iOS 18, *), !reduced {
                StoryPlayer(story: story, records: store.insights.records)
                    .navigationTransition(.zoom(sourceID: story.id, in: storyZoom))
            } else {
                StoryPlayer(story: story, records: store.insights.records)
            }
        }
        .onAppear {
            #if targetEnvironment(simulator)
            switch ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"] {
            case "map": showingMap = true
            case "topics": showingTopics = true
            default: break
            }
            #endif
        }
        .fullScreenCover(isPresented: $showingMap) { NavigationStack { PhotoMap().toolbar { closeButton($showingMap) } } }
        .sheet(isPresented: $showingTopics) { NavigationStack { TopicBrowser().toolbar { closeButton($showingTopics) } } }
    }

    @ViewBuilder private var featured: some View {
            if !stories.isEmpty {
                HStack {
                    Text("今日精选").galleryHeading()
                    Spacer()
                    Text("\(stories.count) 组").font(.subheadline).foregroundStyle(.secondary)
                }
                ScrollView(.horizontal) {
                    LazyHStack(spacing: 12) {
                        ForEach(stories) { story in
                            Button { playing = story } label: {
                                CoverArt(item: story.items.first, title: story.title,
                                         subtitle: "\(story.subtitle) · \(story.items.count) 张", symbol: "sparkles", ratio: 1.72)
                                    .overlay(alignment: .topTrailing) {
                                        Image(systemName: "play.fill").font(.callout)
                                            .foregroundStyle(.white).padding(12)
                                            .galleryFloatingGlass(in: Circle(), interactive: false)
                                            .padding(12)
                                    }
                                    .storyZoomSource(story.id, namespace: storyZoom)
                            }.buttonStyle(.plain).accessibilityHint("播放回忆")
                                .containerRelativeFrame(.horizontal) { value, _ in min(410, value * (stories.count > 1 ? 0.91 : 1)) }
                        }
                    }.scrollTargetLayout()
                }.scrollTargetBehavior(.viewAligned).scrollIndicators(.hidden)
            }
            if !years.isEmpty {
                Text("往年今日").galleryHeading()
                ScrollView(.horizontal) {
                    LazyHStack {
                        ForEach(years) { story in
                            Button { playing = story } label: {
                                CoverArt(item:story.items.first,title:story.title,subtitle:"\(story.items.count) 张",symbol:"calendar",ratio:1.35)
                                    .frame(width:174)
                                    .storyZoomSource(story.id, namespace: storyZoom)
                            }.buttonStyle(.plain)
                        }
                    }
                }.scrollIndicators(.hidden)
            }
    }

    @ViewBuilder private var topics: some View {
        Button { showingTopics = true } label: {
            HStack {
                Text("AI 分类").galleryHeading()
                Spacer()
                Text(index.running ? "识别中 \(index.completed)/\(index.total)" :
                     index.topics.isEmpty ? "查看识别设置" : "\(index.topics.count) 个主题")
                    .font(.subheadline).foregroundStyle(.secondary)
                Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(.secondary)
            }.frame(minHeight: 44).contentShape(Rectangle())
        }.buttonStyle(.plain)
            if !index.topics.isEmpty {
                ScrollView(.horizontal) {
                    LazyHStack(spacing: 12) {
                        ForEach(index.topics) { album in
                            NavigationLink { AlbumPhotos(link: album.link) } label: {
                                CoverArt(item: album.cover, title: album.topic.rawValue, subtitle: "\(album.link.count) 项",
                                         symbol: album.topic.symbol, ratio: 1.17).frame(width: 145)
                            }.buttonStyle(.plain)
                        }
                    }
                }.scrollIndicators(.hidden)
            }
    }

    private func closeButton(_ binding: Binding<Bool>) -> some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) { Button("完成") { binding.wrappedValue = false } }
    }

    private func shortcut(_ title: String, _ icon: String, _ caption: String, _ color: Color) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Image(systemName: icon).font(.title2).foregroundStyle(color).padding(.bottom, 4)
            Text(title).font(.headline)
            Text(caption).font(.caption).foregroundStyle(.secondary).monospacedDigit()
        }.frame(maxWidth: .infinity, alignment: .leading).padding(14)
            .background(color.opacity(0.11), in: RoundedRectangle(cornerRadius: 17))
    }
}

struct ExploreAccessPrompt: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let message: String
    var body: some View {
        ContentUnavailableView {
            Label("需要照片访问权限", systemImage: "photo.on.rectangle")
        } description: {
            Text(message)
        } actions: {
            Button("管理照片访问权限") {
                dismiss()
                store.tab = .account
            }.buttonStyle(.bordered)
        }
    }
}

struct TopicBrowser: View {
    @Environment(GalleryStore.self) private var store
    @AppStorage("gallery.topicScan") private var enabled = true
    var body: some View {
        @Bindable var index = store.intelligence
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Toggle("本机自动分类", isOn: $enabled).font(.headline)
                if store.api != nil {
                    Toggle("同时分析已加载的 NAS 缩略图", isOn: $index.includeNAS)
                        .disabled(store.offline || !enabled)
                }
                Text("在设备上分析照片，不上传、不改动原件。本机照片不会从 iCloud 下载。离开探索即暂停，已有结果会保留。")
                    .font(.footnote).foregroundStyle(.secondary)
                if index.topics.contains(where: { $0.topic.palette }) {
                    Label("模拟器的画面识别结果异常，受影响的照片已按实际色调整理。", systemImage: "paintpalette")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                if index.total > 0 {
                    ProgressView(value: Double(index.completed), total: Double(index.total)) {
                        Text("\(index.running ? "正在整理" : enabled ? "已处理" : "已暂停") · \(index.completed) / \(index.total)")
                            .font(.subheadline.monospacedDigit())
                    }
                }
                if index.skipped > 0 {
                    Text("跳过 \(index.skipped) 项 · \(index.issue ?? "暂时无法读取照片")").font(.footnote)
                    Button("重试跳过的照片") { store.analysis.paused = false; index.retry += 1 }.disabled(index.running || !enabled)
                }
                if index.topics.isEmpty {
                    if !store.canRead && store.api == nil {
                        ExploreAccessPrompt(message: "允许访问照片，或连接 NAS 并开启缩略图分析，即可按主题浏览。")
                    } else if index.running { ProgressView("正在识别画面…").frame(maxWidth: .infinity).padding(.top, 50) }
                    else {
                        ContentUnavailableView("暂无分类", systemImage: "sparkles",
                            description: Text("有足够把握时才显示主题。部分照片可能属于多个主题。"))
                    }
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 140), spacing: 12)], spacing: 12) {
                    ForEach(index.topics) { album in
                        NavigationLink { AlbumPhotos(link: album.link) } label: {
                            CoverArt(item: album.cover, title: album.topic.rawValue, subtitle: "\(album.link.count) 项",
                                     symbol: album.topic.symbol)
                        }.buttonStyle(.plain)
                    }
                }
            }.padding()
        }.navigationTitle("AI 分类").navigationBarTitleDisplayMode(.inline)
    }
}

struct StoryPlayer: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityReduceMotion) private var reduced
    let story: SmartStory
    @State private var draft: StoryDraft
    @State private var musicFile: ShareBatch?
    private var slides: [GalleryItem] { draft.slides }
    @State private var index = 0
    @State private var paused = false
    @State private var gallery = false
    @State private var movie = false

    init(story: SmartStory, records: [String: PhotoInsight]) {
        self.story = story
        _draft = State(initialValue: StoryDraft(title: story.title, slides: story.selected(records: records)))
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                ProgressView(value: Double(index + 1), total: Double(max(1, slides.count))).tint(.white).padding(.horizontal)
                TabView(selection: $index) {
                    ForEach(slides.indices, id: \.self) { i in
                        GalleryImage(item: slides[i], large: true).tag(i)
                    }
                }.tabViewStyle(.page(indexDisplayMode: .never))
                if slides.indices.contains(index) {
                    Text(slides[index].date.wallLabel(.day)).font(.headline)
                    Text("\(index + 1) / \(slides.count)").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                }
                Button("制作回忆视频",systemImage:"film.stack") {paused=true;movie=true}.buttonStyle(.bordered).tint(.white)
                HStack(spacing: 32) {
                    Button("上一张", systemImage: "backward.fill") { advance(-1) }.disabled(index == 0)
                    Button(paused ? "播放" : "暂停", systemImage: paused ? "play.fill" : "pause.fill") {
                        if paused && index == slides.count - 1 { index = 0 }
                        paused.toggle()
                    }.font(.title)
                    Button("下一张", systemImage: "forward.fill") { advance(1) }.disabled(index == slides.count - 1)
                }.labelStyle(.iconOnly).buttonStyle(.bordered).tint(.white).padding(.bottom)
            }
            .background(.black).navigationTitle(draft.title).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                ToolbarItem(placement: .topBarTrailing) {
                    AirPlayButton().frame(width: 44, height: 44).accessibilityLabel("隔空播放")
                }
                ToolbarItem(placement: .primaryAction) {
                    Button("全部 \(story.items.count) 张") { paused = true; gallery = true }
                }
            }
            .sheet(isPresented: $movie, onDismiss: { index = 0 }) {
                StoryExportPage(story: story, draft: $draft, musicFile: $musicFile)
            }
            .onAppear{
                #if targetEnvironment(simulator)
                if ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"]=="movie"{paused=true;movie=true}
                #endif
            }
            .navigationDestination(isPresented: $gallery) { AlbumPhotos(link: story.album) }
            .task(id: "\(index)-\(paused)-\(phase == .active)-\(gallery)") {
                guard !paused, phase == .active, !gallery else { return }
                do { try await Task.sleep(for: .seconds(draft.seconds)) } catch { return }
                if index + 1 < slides.count { advance(1) } else { paused = true }
            }
        }.preferredColorScheme(.dark).tint(.white)
    }

    private func advance(_ delta: Int) {
        withAnimation(reduced ? nil : .easeInOut(duration: 0.32)) {
            index = max(0, min(slides.count - 1, index + delta))
        }
    }
}

private extension View {
    @ViewBuilder func storyZoomSource(_ id: String, namespace: Namespace.ID) -> some View {
        if #available(iOS 18, *) {
            matchedTransitionSource(id: id, in: namespace) { config in
                config.clipShape(RoundedRectangle(cornerRadius: GalleryStyle.corner, style: .continuous))
            }
        } else { self }
    }
}
