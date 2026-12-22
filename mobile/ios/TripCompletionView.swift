import SwiftUI
import Photos

/// Used by both the travel map and the family album list.
struct TripDraftSection: View {
    var preset = TripCriteria(seed: [])
    var refreshed: () async -> Void = {}
    @Environment(GalleryStore.self) private var store
    @State private var drafts = [TripDraft.Summary]()
    @State private var loadedScope: UUID?
    @State private var error: String?

    var body: some View {
        Section {
            TripDraftRow(preset: preset, draft: nil, refreshed: refresh, remove: {})
                .task(id: store.visibleScope) { await reload() }
            if let error { Text(error).font(.footnote).foregroundStyle(.secondary) }
            ForEach(store.visibleScope == loadedScope ? drafts : []) { draft in
                TripDraftRow(preset: preset, draft: draft, refreshed: refresh) {
                    let scope = store.visibleScope
                    do {
                        try await PickShelf.shared.deleteTrip(draft.id, scope: scope)
                        await reload()
                    } catch { self.error = error.localizedDescription }
                }
            }
        } header: { Text("家庭选片草稿") } footer: {
            Text("草稿仅保存在这台设备上。打开时会复查原件和当前权限。")
        }
    }

    private func refresh() async {
        await reload()
        await refreshed()
    }

    private func reload() async {
        let scope = store.visibleScope
        error = nil
        do {
            let saved = try await PickShelf.shared.trips(scope)
            guard !Task.isCancelled, scope == store.visibleScope else { return }
            loadedScope = scope
            drafts = saved
        } catch { self.error = error.localizedDescription }
    }
}

// A Section is spread across several reusable List cells. Keep the sheet
// and its draft identity on the single button that presented it.
private struct TripDraftRow: View {
    let preset: TripCriteria
    let draft: TripDraft.Summary?
    let refreshed: () async -> Void
    let remove: () async -> Void
    @State private var present = false
    @State private var confirm = false

    var body: some View {
        Button { present = true } label: {
            if let draft {
                HStack {
                    Image(systemName: "photo.stack")
                    VStack(alignment: .leading) {
                        Text(draft.title).foregroundStyle(.primary)
                        Text("\(draft.count) 项 · \(draft.saved.formatted(date: .abbreviated, time: .shortened))")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
            } else {
                Label("补全这次旅行", systemImage: "map")
            }
        }
        .accessibilityIdentifier(draft == nil ? "trip.new" : "trip.resume")
        .fullScreenCover(isPresented: $present, onDismiss: { Task { await refreshed() } }) {
            TripCompletionView(criteria: preset, initialDraft: draft?.id)
        }
        .swipeActions {
            if draft != nil { Button("删除草稿", role: .destructive) { confirm = true } }
        }
        .confirmationDialog("删除「\(draft?.title ?? "")」的草稿？", isPresented: $confirm, titleVisibility: .visible) {
            Button("删除草稿", role: .destructive) { Task { await remove() } }
        } message: { Text("不会删除照片或已创建的家庭相册。") }
    }
}

struct TripCompletionView: View {
    private enum Job: Equatable { case search, open(UUID), save, create }
    @Environment(GalleryStore.self) private var store
    @EnvironmentObject private var work: UploadModel
    @Environment(\.dismiss) private var dismiss
    @State private var criteria: TripCriteria
    @State private var result: TripResult?
    @State private var selection = Set<String>()
    @State private var nasIDs = Set<String>()
    @State private var title = ""
    @State private var draftID = UUID()
    @State private var saved = false
    @State private var confirm = false
    @State private var created: FamilyCatalog.Album?
    @State private var job: Job?
    @State private var progress = ""
    @State private var error: String?
    @State private var configured = false

    init(criteria: TripCriteria, initialDraft: UUID? = nil) {
        _criteria = State(initialValue: criteria)
        _job = State(initialValue: initialDraft.map(Job.open))
    }

    private var nasCount: Int { selection.intersection(nasIDs).count }
    private var cleaned: String { title.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var online: Bool { store.api != nil && !store.offline }

    var body: some View {
        NavigationStack {
            List {
                if let error { Section { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.orange) } }
                if let job {
                    HStack(spacing: 12) { ProgressView(); Text(progress) }
                    if job == .search { Button("停止补查", role: .cancel) { self.job = nil } }
                } else if let created {
                    Section {
                        Label("家庭相册已创建", systemImage: "checkmark.circle.fill").foregroundStyle(.teal)
                        NavigationLink { FamilyDetail(album: created) } label: {
                            Label("邀请家人并共同选片", systemImage: "person.2")
                        }
                    } footer: { Text("你可以在「家庭共享」里继续管理《\(created.name)》。") }
                } else if let result {
                    review(result)
                } else {
                    scopeForm
                }
            }
            // The date form may end several screens down at accessibility sizes.
            // Start the results and the album confirmation at their own tops.
            .id(created != nil ? 2 : result != nil ? 1 : 0)
            .navigationTitle(result == nil ? "补全这次旅行" : "家庭选片草稿")
            .navigationBarTitleDisplayMode(.inline)
            .scrollDismissesKeyboard(.interactively)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }.disabled(job == .create || job == .save)
                }
                if result != nil && created == nil && job == nil {
                    ToolbarItem(placement: .primaryAction) {
                        Button("调整范围") {
                            result = nil
                            saved = false
                            error = nil
                            draftID = UUID()
                            criteria.phone = criteria.phone && store.canRead
                            criteria.nas = criteria.nas && online
                        }
                    }
                }
            }
            .confirmationDialog("创建家庭相册？", isPresented: $confirm, titleVisibility: .visible) {
                Button("创建相册（\(nasCount) 项）") { job = .create }
            } message: {
                Text("只添加已选的 \(nasCount) 项 NAS 原件。\(selection.count - nasCount) 项仅在本机，会留在草稿里。不会自动邀请成员。")
            }
        }
        .interactiveDismissDisabled(job == .create || job == .save)
        .onAppear {
            guard !configured else { return }
            configured = true
            criteria.phone = store.canRead
            criteria.nas = online
        }
        .onChange(of: store.visibleScope) { dismiss() }
        .onChange(of: store.status) { _, _ in
            if result != nil && criteria.phone { dismiss() }
            if !store.canRead { criteria.phone = false }
        }
        .onChange(of: store.localGeneration) {
            if let result, created == nil, PickReference.lostAccess(to: result.preview.items, in: store.local) { dismiss() }
        }
        .task(id: job) { if let job { await run(job) } }
    }

    @ViewBuilder private var scopeForm: some View {
        Section {
            DatePicker("开始", selection: $criteria.start, displayedComponents: .date)
            DatePicker("结束", selection: $criteria.end, displayedComponents: .date)
            TextField("地点，可输入多个城市", text: $criteria.places).accessibilityIdentifier("trip.places")
            if !criteria.terms.isEmpty { Toggle("也包含没有地点的照片", isOn: $criteria.includeUnknown) }
        } header: { Text("确认拍摄日期和地点") } footer: {
            if WallDate.key(criteria.start) > WallDate.key(criteria.end) {
                Text("结束日期不能早于开始日期。").foregroundStyle(.orange)
            } else {
                Text("地点用顿号或逗号分隔，留空不限地点。本机按离线城市表估算。不会纳入拍摄日期未知或仅有估算年份的项目。")
            }
        }
        Section {
            Toggle(store.status == .limited ? "本机（部分照片）" : "本机", isOn: $criteria.phone).disabled(!store.canRead)
            Toggle("NAS 图库", isOn: $criteria.nas).disabled(!online)
            if criteria.phone && criteria.nas { Toggle("核对尚未匹配的原件", isOn: $criteria.verify) }
        } header: { Text("补查范围") } footer: {
            VStack(alignment: .leading, spacing: 4) {
                if !store.canRead { Text("在系统设置里允许照片访问后，可一并补查本机。") }
                if !online { Text("登录并连接 NAS 后可补查图库。") }
                Text("仅查看已授权的项目，不读取隐私文件夹。只合并核对一致的原件，无需从 iCloud 下载。")
            }
        }
        Section {
            Button { job = .search } label: {
                Label("按此范围补查", systemImage: "magnifyingglass").frame(maxWidth: .infinity)
            }.buttonStyle(.borderedProminent).accessibilityIdentifier("trip.search")
                .disabled((!criteria.phone && !criteria.nas) || WallDate.key(criteria.start) > WallDate.key(criteria.end))
        }.listRowBackground(Color.clear)
    }

    @ViewBuilder private func review(_ result: TripResult) -> some View {
        let preview = result.preview
        Section {
            LabeledContent(criteria.span.label, value: criteria.terms.isEmpty ? "不限地点" : criteria.places)
            LabeledContent("本机 \(preview.local) · NAS \(preview.nas)", value: "合并 \(preview.shared) 对")
            if result.unverified > 0 { Text("有 \(result.unverified) 项未能核实原件，已单独保留。").font(.footnote) }
            if result.removed > 0 { Text("已排除 \(result.removed) 项失效、已变化或无权查看的原件。").font(.footnote) }
        }
        if preview.items.isEmpty {
            ContentUnavailableView("没有符合条件的项目", systemImage: "map", description: Text("请调整日期或放宽地点限制。"))
        } else {
            Section {
                TextField("草稿名称", text: Binding(get: { title }, set: { title = $0; saved = false }))
                Button { job = .save } label: {
                    Label(saved ? "草稿已保存在本机" : "保存家庭选片草稿", systemImage: saved ? "checkmark.circle" : "square.and.arrow.down")
                }.disabled(saved || selection.isEmpty || cleaned.isEmpty || cleaned.utf16.count > 100)
                    .accessibilityIdentifier("trip.save")
                if saved && nasCount > 0 && online && store.api?.session.role != "viewer" {
                    Button("创建家庭相册…") { confirm = true }.disabled(nasCount > 1000)
                }
            } footer: {
                if cleaned.utf16.count > 100 { Text("名称过长，请缩短到 100 个字符以内。") }
                else if nasCount > 1000 { Text("创建家庭相册时最多选择 1,000 项 NAS 原件，请减少选择。") }
                else { Text("已选 \(selection.count) 项，其中 \(nasCount) 项可从 NAS 添加。本机独有项目仅留在草稿，不会自动上传或分享。") }
            }
            Section {
                HStack {
                    Button(selection.count == preview.items.count ? "取消全选" : "全选") {
                        selection = selection.count == preview.items.count ? [] : Set(preview.items.map(\.id))
                        saved = false
                    }.buttonStyle(.borderless)
                    Spacer()
                    if !nasIDs.isEmpty && preview.local > preview.shared {
                        Button("仅选 NAS") { selection = nasIDs; saved = false }.buttonStyle(.borderless)
                    }
                }
                ForEach(preview.items) { item in
                    Button {
                        if !selection.insert(item.id).inserted { selection.remove(item.id) }
                        saved = false
                    } label: {
                        TripChoiceRow(item: item, checked: selection.contains(item.id))
                    }.buttonStyle(.plain)
                }
            } header: { Text("核对选片 · \(preview.items.count) 项") }
        }
    }

    private func display(_ value: TripResult) {
        result = value
        selection = Set(value.preview.items.map(\.id))
        nasIDs = Set(value.preview.items.compactMap { $0.remote != nil ? $0.id : nil })
    }

    private func run(_ action: Job) async {
        let scope = store.visibleScope
        error = nil
        defer { if !Task.isCancelled && job == action { job = nil } }
        do {
            switch action {
            case .search:
                progress = "正在检查本机访问范围…"
                let found = try await store.completeTrip(criteria, work: work) { progress = $0 }
                try Task.checkCancellation()
                display(found)
                title = (criteria.terms.first ?? "旅行") + " · " + WallDate.key(criteria.start)
            case .open(let id):
                progress = "正在复查草稿中的原件…"
                let draft = try await PickShelf.shared.trip(id, scope: scope)
                guard store.visibleScope == scope else { throw GalleryError.differentAccount }
                let rows = try await store.resolveDraft(draft.selection, work: work) { done, total in
                    progress = "正在复查草稿 · \(done) / \(total)"
                }
                let current = rows.compactMap { $0 }
                display(TripResult(preview: try SelectionPreview(current), unverified: 0, removed: rows.count - current.count))
                title = draft.title
                criteria = draft.criteria
                draftID = draft.id
                saved = current.count == rows.count
            case .save:
                guard let result else { return }
                progress = "正在保存草稿…"
                let refs = result.preview.items.filter { selection.contains($0.id) }.map(PickReference.init)
                let draft = TripDraft(id: draftID, title: cleaned, criteria: criteria, selection: refs)
                try await PickShelf.shared.saveTrip(draft, scope: scope)
                saved = true
            case .create:
                guard let api = store.api, let result, saved else { return }
                progress = "正在核对并创建家庭相册…"
                let items = result.preview.items.filter { selection.contains($0.id) }
                let request = try TripDraft.FamilyRequest(name: cleaned, items: items)
                struct Reply: Decodable { let id: Int }
                let data = try await api.mutate("family/from-trip", request)
                let id = try JSONDecoder().decode(Reply.self, from: data).id
                guard scope == store.visibleScope else { return }
                created = FamilyCatalog.Album(id: id, name: cleaned, role: "owner", ids: request.ids, members: [])
            }
        } catch is CancellationError { return }
        catch {
            guard !Task.isCancelled else { return }
            let response = error as NSError
            let missingEndpoint: Bool
            if case GalleryError.unavailable(404) = error { missingEndpoint = true }
            else { missingEndpoint = response.domain == "LuminaAPI" && response.code == 404 }
            self.error = action == .create && missingEndpoint
                ? "当前 NAS 尚未支持从草稿创建相册，请更新相册服务。"
                : error.localizedDescription
            if let scope { await store.handle(error, scope: scope) }
        }
    }
}

private struct TripChoiceRow: View {
    let item: GalleryItem
    let checked: Bool

    var body: some View {
        HStack(spacing: 12) {
            GalleryImage(item: item, cover: true).frame(width: 60, height: 60)
                .clipShape(.rect(cornerRadius: 9)).allowsHitTesting(false)
            VStack(alignment: .leading, spacing: 4) {
                Text(item.date.formatted(date: .abbreviated, time: .shortened)).font(.subheadline)
                if let name = TripCriteria.locations(item).first {
                    Text(name).lineLimit(2).font(.footnote).foregroundStyle(.secondary)
                }
                Text(item.local == nil ? "NAS" : item.remote == nil ? "仅本机" : "本机与 NAS · 已核对")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            Image(systemName: checked ? "checkmark.circle.fill" : "circle")
                .foregroundStyle(checked ? Color.accentColor : .secondary)
        }.contentShape(Rectangle()).accessibilityElement(children: .combine)
            .accessibilityValue(checked ? "已选" : "未选")
    }
}
