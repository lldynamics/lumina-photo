import SwiftUI

extension Discovery.People.Person: Identifiable {}

struct PersonAvatar: View {
    let person: Discovery.People.Person
    var body: some View {
        Group {
            if let id = person.coverFaceId { NASArtwork(path: "faces/\(id)/thumb") }
            else { Image(systemName: "person.crop.circle.fill").font(.title) }
        }.frame(width: 44, height: 44).clipShape(Circle()).accessibilityHidden(true)
    }
}

struct GroupPortraits: View {
    @Environment(GalleryStore.self) private var store
    let people: [Discovery.People.Person]
    @State private var chosen = Set<Int>()
    @State private var busy = false
    @State private var error: String?
    @State private var link: AlbumLink?
    @State private var show = false
    var body: some View {
        List {
            Section {
                ForEach(people) { person in
                    Button {
                        if !chosen.insert(person.id).inserted { chosen.remove(person.id) }
                        error = nil
                    } label: {
                        HStack {
                            PersonAvatar(person: person)
                            Text(person.displayName).foregroundStyle(.primary)
                            Spacer()
                            Image(systemName: chosen.contains(person.id) ? "checkmark.circle.fill" : "circle")
                        }
                    }.accessibilityValue(chosen.contains(person.id) ? "已选" : "未选")
                }
            } footer: { Text("至少选两人，仅显示他们同时出现的照片。") }
            if let error { Text(error).foregroundStyle(.secondary) }
        }.disabled(busy)
        .safeAreaInset(edge: .bottom) {
            Button { Task { await search() } } label: {
                if busy { ProgressView() }
                else { Text("查找合照 · 已选 \(chosen.count) 人").frame(maxWidth: .infinity) }
            }.galleryPrimaryAction().controlSize(.large)
                .disabled(chosen.count < 2 || busy).padding().background(.bar)
        }
        .navigationTitle("多人合照")
        .navigationDestination(isPresented: $show) { if let link { AlbumPhotos(link: link) } }
    }

    private func search() async {
        guard !busy, let api = store.api else { return }
        busy = true
        defer { busy = false }
        error = nil
        do {
            let targets = people.filter { chosen.contains($0.id) }.sorted { $0.mediaCount < $1.mediaCount }
            var matches: [Int]?
            for person in targets {
                try Task.checkCancellation()
                let ids = try await api.selection(["personId": String(person.id)]).ids
                if let intersection = matches {
                    let included = Set(ids)
                    matches = intersection.filter { included.contains($0) }
                } else { matches = ids }
                if matches?.isEmpty == true { break }
            }
            guard store.visibleScope == api.session.scope else { return }
            guard let matches, !matches.isEmpty else { error = "还没找到他们的合照，可以减少选择的人数。"; return }
            link = AlbumLink(id: "people." + chosen.sorted().map(String.init).joined(separator: "-"),
                             title: targets.map(\.displayName).joined(separator: "、"), count: matches.count,
                             symbol: "person.2", ids: matches)
            show = true
        } catch {
            self.error = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }
}

struct FaceEditor: View {
    private struct Face: Identifiable, Decodable { let id: Int, mediaId: Int }
    private struct Page: Decodable { let faces: [Face], more: Bool }
    private struct Move: Encodable { let faceIds: [Int], targetPersonId: Int?, newPersonName: String? }

    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let person: Discovery.People.Person
    let people: [Discovery.People.Person]
    @State private var selected = Set<Int>()
    @State private var faces = [Face]()
    @State private var more = false
    @State private var busy = false
    @State private var error: String?
    @State private var mode = 0
    @State private var target = 0
    @State private var name = ""
    @State private var confirming = false
    private var path: String { "people/\(person.id)" }
    private var trimmed: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var action: String { ["设为头像", "纠正归属", "拆分为新人物"][mode] }
    private var ready: Bool {
        !busy && !selected.isEmpty && (mode == 0 ? selected.count == 1 : mode == 1 ? target > 0 : !trimmed.isEmpty && trimmed.utf16.count <= 80)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Picker("操作", selection: $mode) {
                    Text("头像").tag(0)
                    Text("纠错").tag(1)
                    Text("拆分").tag(2)
                }.pickerStyle(.segmented)
                    .onChange(of: mode) { _, value in if value == 0 { selected = [] } }
                if mode == 1 {
                    Picker("移到", selection: $target) {
                        Text("选择正确人物").tag(0)
                        ForEach(people.filter { $0.id != person.id }) { Text($0.displayName).tag($0.id) }
                    }
                } else if mode == 2 {
                    TextField("新人物的名字", text: $name).textFieldStyle(.roundedBorder)
                }
                Text(mode == 0 ? "选择一张清晰头像。" : "点选识别有误的人脸，长按可查看原照片。每次最多 500 张。")
                    .font(.footnote).foregroundStyle(.secondary)
                if let error { Text(error).foregroundStyle(.secondary) }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 92), spacing: 8)], spacing: 8) {
                    ForEach(faces) { face in
                        Button {
                            if selected.contains(face.id) { selected.remove(face.id) }
                            else if mode == 0 { selected = [face.id] }
                            else if selected.count < 500 { selected.insert(face.id) }
                        } label: {
                            NASArtwork(path: "faces/\(face.id)/thumb")
                                .aspectRatio(1, contentMode: .fit).clipShape(.rect(cornerRadius: 14))
                                .overlay(alignment: .bottomTrailing) {
                                    Image(systemName: selected.contains(face.id) ? "checkmark.circle.fill" : "circle")
                                        .font(.title2).foregroundStyle(.white, GalleryPalette.actionFill).shadow(radius: 2).padding(6)
                                }
                                .overlay(alignment: .topLeading) {
                                    if face.id == person.coverFaceId {
                                        Text("当前").font(.caption).padding(4).background(.thinMaterial, in: Capsule()).padding(4)
                                    }
                                }
                        }.accessibilityLabel("人脸 \(face.id)").accessibilityValue(selected.contains(face.id) ? "已选" : "未选")
                        .contextMenu {
                            Button("仅选这张") { selected = [face.id] }
                        } preview: {
                            NASArtwork(path: "media/\(face.mediaId)/thumb/lg", fit: true)
                                .frame(width: 280, height: 320)
                        }
                    }
                }
                if busy { ProgressView() }
                if more { Button("加载更多") { Task { await fetch() } } }
            }.padding()
        }
        .safeAreaInset(edge: .bottom) {
            Button("\(action) · \(selected.count)") {
                if mode == 0 { Task { await save() } } else { confirming = true }
            }.galleryPrimaryAction().controlSize(.large).disabled(!ready).padding().frame(maxWidth: .infinity).background(.bar)
        }
        .navigationTitle(person.displayName).navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } } }
        .disabled(busy).interactiveDismissDisabled(busy)
        .confirmationDialog("将选中 \(selected.count) 张人脸移到「\(mode == 2 ? trimmed : people.first { $0.id == target }?.displayName ?? "")」？",
                            isPresented: $confirming, titleVisibility: .visible) {
            Button("确认" + action) { Task { await save() } }
        } message: { Text("修改将同步到 NAS。移走全部人脸后，原人物会从列表消失。") }
        .task { if faces.isEmpty { await fetch() } }
    }

    private func fetch() async {
        guard let api = store.api, !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let page: Page = try await api.get(path + "/faces", ["after": String(faces.last?.id ?? 0)])
            guard store.visibleScope == api.session.scope else { return }
            faces += page.faces
            more = page.more
            error = faces.isEmpty ? "没有可用人脸。" : nil
        } catch GalleryError.unavailable(404) { error = "当前 NAS 尚未安装人物拆分接口。" }
        catch {
            self.error = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }

    private func save() async {
        guard let api = store.api, ready, let first = selected.first else { return }
        busy = true
        defer { busy = false }
        do {
            if mode == 0 {
                struct Response: Decodable { let person: Discovery.People.Person }
                let result = try await api.mutate(path, ["coverFaceId": first], method: "PATCH")
                let changed = try JSONDecoder().decode(Response.self, from: result).person
                guard changed.id == person.id, changed.coverFaceId == first else { throw GalleryError.unavailable(409) }
            } else {
                let move = Move(faceIds: selected.sorted(), targetPersonId: mode == 1 ? target : nil,
                                newPersonName: mode == 2 ? trimmed : nil)
                _ = try await api.mutate(path + "/move", move)
            }
            guard store.visibleScope == api.session.scope else { return }
            await store.refreshRemote()
            dismiss()
        } catch {
            self.error = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }
}
