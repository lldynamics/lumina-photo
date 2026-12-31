import SwiftUI

struct FamilyProjectEditor: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let albumID: Int
    let scope: UUID
    let ballot: FamilyBallot
    @State var project: FamilyBallot.Project
    @State private var picking = false
    @State private var confirm = false
    @State private var saving = false
    @State private var conflict = false
    @State private var issue: String?
    @State private var movie: Movie?
    @State private var discard = false
    private struct Movie: Identifiable {
        let id = UUID()
        let draft: StoryDraft
    }
    private var movieMode: Bool { project.kind == .movie }
    private var title: String { project.title.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var available: [FamilyBallot.Item] { ballot.items.filter { !movieMode || !$0.video } }
    private var changed: Bool {
        ballot.edit && project != ballot.projects.first { $0.kind == project.kind }
    }

    var body: some View {
        NavigationStack {
            List {
                if let issue { Text(issue).foregroundStyle(.secondary) }
                if project.rebuildStamp != nil {
                    Text("原作品含不可用的项目。保存后将用当前选片重建作品，原有编排会被替换。")
                        .foregroundStyle(.secondary)
                }
                Section {
                    TextField("作品名称", text: $project.title).disabled(!ballot.edit)
                    if project.version > 0 {
                        LabeledContent("家庭共享", value: "第 \(project.version) 版")
                    }
                    if ballot.edit {
                        Button("选择项目", systemImage: "plus.rectangle.on.rectangle") { picking = true }
                            .accessibilityIdentifier("family.choose")
                    }
                    if !project.ids.isEmpty {
                        if movieMode {
                            Button("预览与导出回忆视频", systemImage: "film") { Task { await prepareMovie() } }
                                .accessibilityIdentifier("family.movie.preview")
                        } else {
                            NavigationLink {
                                AlbumPhotos(link: AlbumLink(id: "family.trip.\(albumID)", title: title, count: project.ids.count,
                                                            symbol: project.kind.icon, ids: project.ids, preserveOrder: true))
                            } label: { Label("打开旅行相册", systemImage: "photo.stack") }
                        }
                    }
                } footer: {
                    Text(movieMode ? "家庭版只保存选片、顺序和制作参数。预览与导出会创建本机草稿，不上传音频和视频。" :
                            "保存后全体授权成员可打开旅行相册。移出作品不会删除家庭相册里的内容。")
                }
                if movieMode { options }
                Section {
                    if project.ids.isEmpty { Text("还未选中项目").foregroundStyle(.secondary) }
                    ForEach(project.ids, id: \.self) { id in
                        HStack {
                            NASArtwork(path: "media/\(id)/thumb/sm")
                                .frame(width: 76, height: 60).clipShape(.rect(cornerRadius: 9))
                            Text(id == project.ids.first ? "封面" : "项目 \(id)").font(.subheadline)
                            Spacer()
                            if ballot.edit, id != project.ids.first {
                                Button("设为封面") {
                                    project.ids.removeAll { $0 == id }
                                    project.ids.insert(id, at: 0)
                                }.buttonStyle(.borderless).font(.footnote)
                            }
                        }
                    }
                    .onMove(perform: ballot.edit ? { project.ids.move(fromOffsets: $0, toOffset: $1) } : nil)
                    .onDelete(perform: ballot.edit ? { project.ids.remove(atOffsets: $0) } : nil)
                } header: { Text("\(project.ids.count) / \(project.kind.limit) 项 · 首项为封面") }
            }
            .navigationTitle("共同制作" + project.kind.title).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { if changed { discard = true } else { dismiss() } }
                }
                if ballot.edit { ToolbarItem(placement: .primaryAction) { EditButton() } }
            }
            .safeAreaInset(edge: .bottom) {
                if ballot.edit {
                    VStack(spacing: 5) {
                        if conflict {
                            Text("其他成员已更新作品。请关闭并重新打开后合并修改。")
                                .font(.footnote).foregroundStyle(.secondary)
                        } else if title.count > 60 {
                            Text("作品名称限 60 字。").font(.footnote)
                        }
                        Button { confirm = true } label: {
                            Label("保存到家庭相册", systemImage: "person.2").frame(maxWidth: .infinity)
                        }.galleryPrimaryAction().controlSize(.large)
                            .disabled(!changed || conflict || project.ids.isEmpty || title.isEmpty || title.count > 60)
                            .accessibilityIdentifier("family.publish")
                    }.padding().background(.bar)
                }
            }
            .disabled(saving)
            .overlay { if saving { ProgressView().padding().background(.regularMaterial, in: .rect(cornerRadius: 12)) } }
            .interactiveDismissDisabled(changed || saving)
            .onChange(of: store.visibleScope) { _, new in if new != scope { dismiss() } }
            .confirmationDialog("共享这份\(project.kind.title)？", isPresented: $confirm, titleVisibility: .visible) {
                if project.rebuildStamp != nil {
                    Button("确认重建并替换", role: .destructive) { Task { await save() } }
                } else {
                    Button("确认保存") { Task { await save() } }
                }
            } message: { Text("这会更新家庭成员看到的作品，保留家庭相册中的原件。") }
            .confirmationDialog("关闭后将放弃本次未保存的编排", isPresented: $discard, titleVisibility: .visible) {
                Button("放弃本次编排", role: .destructive) { dismiss() }
            }
            .sheet(isPresented: $picking) {
                ProjectPicker(items: available, limit: project.kind.limit, selection: project.ids) { project.ids = $0 }
            }
            .sheet(item: $movie) { value in FamilyMoviePreview(draft: value.draft) }
        }
    }

    private var options: some View {
        Section("共同制作参数") {
            Stepper("每张 \(project.seconds) 秒", value: $project.seconds, in: 2...8)
            Picker("配乐", selection: $project.sound) {
                ForEach([StorySound.calm, .bright, .none], id: \.self) { mode in
                    Text(mode.displayTitle).tag(mode.legacyValue)
                }
            }
            Toggle("竖屏", isOn: $project.portrait)
            Toggle("1080p", isOn: $project.hd)
            Toggle("叠化转场", isOn: $project.fade)
        }.disabled(!ballot.edit)
    }

    private func save() async {
        guard !saving, let api = store.api, api.session.scope == scope, ballot.edit else { return }
        saving = true
        issue = nil
        defer { saving = false }
        do {
            _ = try await api.mutate("family/\(albumID)/picks/project", project)
            if api.matchesAccess(store.api) { dismiss() }
        } catch {
            guard api.matchesAccess(store.api) else { return }
            if error.luminaStatusCode == 409 { conflict = true }
            else { issue = error.localizedDescription }
            await store.handle(error, scope: scope)
        }
    }

    private func prepareMovie() async {
        guard !saving, let api = store.api, api.session.scope == scope else { return }
        saving = true
        issue = nil
        defer { saving = false }
        do {
            let photos = try await api.items(GalleryPage(ids: project.ids, filter: [:]))
            guard store.visibleScope == scope else { return }
            movie = Movie(draft: try project.movie(photos))
        } catch {
            issue = error.localizedDescription
            await store.handle(error, scope: scope)
        }
    }
}

private struct FamilyMoviePreview: View {
    @State var draft: StoryDraft
    @State private var audio: ShareBatch?
    let story: SmartStory
    init(draft: StoryDraft) {
        _draft = State(initialValue: draft)
        story = SmartStory(id: draft.id.uuidString, title: draft.title, subtitle: "家庭共同制作", items: draft.slides)
    }
    var body: some View {
        StoryExportPage(story: story, draft: $draft, musicFile: $audio)
    }
}

private struct ProjectPicker: View {
    @Environment(\.dismiss) private var dismiss
    let items: [FamilyBallot.Item]
    let limit: Int
    @State var selection: [Int]
    let apply: ([Int]) -> Void

    var body: some View {
        NavigationStack {
            List {
                Button("按得票顺序选择有票项目") { selection = Array(items.filter { $0.count > 0 }.prefix(limit).map(\.id)) }
                ForEach(items) { item in
                    let picked = selection.contains(item.id)
                    Button {
                        if picked { selection.removeAll { $0 == item.id } }
                        else if selection.count < limit { selection.append(item.id) }
                    } label: {
                        HStack {
                            NASArtwork(path: "media/\(item.id)/thumb/sm").frame(width: 68, height: 56)
                                .clipShape(.rect(cornerRadius: 9))
                            Text((item.video ? "视频" : "照片") + " · \(item.count) 票")
                            Spacer()
                            Image(systemName: picked ? "checkmark.circle.fill" : "circle")
                        }
                    }.disabled(!picked && selection.count >= limit)
                        .accessibilityLabel("项目 \(item.id)，\(item.count) 票").accessibilityValue(picked ? "已选" : "未选")
                }
            }
            .navigationTitle("已选 \(selection.count) / \(limit) 项").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("完成") { apply(selection); dismiss() } }
            }
        }
    }
}
