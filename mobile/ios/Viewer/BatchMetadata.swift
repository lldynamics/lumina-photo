import Photos
import SwiftUI

struct BatchDateSheet: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let items: [GalleryItem]
    let onDone: (String) -> Void

    @State private var mode = 0 // 0 = offset, 1 = set, 2 = historical
    @State private var offsetHours = 0
    @State private var offsetMinutes = 0
    @State private var baseDate = Date()
    @State private var incrementSeconds = 1
    @State private var startYearText = ""
    @State private var endYearText = ""
    @State private var season: EstimateSeason = .none
    @State private var basis = ""
    @State private var clearEstimate = false
    @State private var editDevice = false
    @State private var editNAS = false
    @State private var confirm = false
    @State private var owner: UUID?
    @State private var submitted = false
    @State private var busy = false
    @State private var issue: String?

    private var remoteIDs: [Int] { items.compactMap { $0.remote?.id } }
    private var localIDs: [String] { items.compactMap { $0.local?.id } }

    private var online: Bool { store.api != nil && !store.offline && store.api?.session.role != "viewer" }
    private var device: Bool { editDevice && mode != 2 }
    private var nas: Bool { editNAS || mode == 2 }
    private var valid: Bool {
        guard !busy && !submitted && (device || nas), owner == store.visibleScope else { return false }
        if nas && (!online || remoteIDs.isEmpty) { return false }
        if device && (!store.canRead || localIDs.isEmpty) { return false }
        return mode != 0 || offsetHours * 60 + offsetMinutes != 0
    }
    private var summary: String {
        [device ? "本机 \(localIDs.count) 项" : "", nas ? "NAS \(remoteIDs.count) 项" : ""]
            .filter { !$0.isEmpty }.joined(separator: "，")
    }
    private var operation: String {
        if mode == 0 { return "偏移 \(offsetHours * 60 + offsetMinutes) 分钟" }
        if mode == 1 { return "从 \(baseDate.formatted()) 开始，每项递增 \(incrementSeconds) 秒" }
        return clearEstimate ? "清除大致年代" : "标注大致年代 \(startYearText) \(endYearText) \(season.title)"
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("修改方式", selection: $mode) {
                        Text("偏移时间").tag(0)
                        Text("指定时间").tag(1)
                        if !remoteIDs.isEmpty && (online || mode == 2) {
                            Text("大致年代").tag(2)
                        }
                    }.pickerStyle(.segmented)
                } footer: {
                    Text("已选 \(items.count) 项（本机 \(localIDs.count) · NAS \(remoteIDs.count)）。")
                }

                if mode != 2 {
                    Section("应用范围") {
                        if !localIDs.isEmpty {
                            Toggle("系统相册 · \(localIDs.count) 项", isOn: $editDevice).disabled(!store.canRead)
                        }
                        if !remoteIDs.isEmpty {
                            Toggle("NAS · \(remoteIDs.count) 项", isOn: $editNAS).disabled(!online)
                            if !online { Text("NAS 暂不可写，未选中的图库保持不变。").font(.footnote) }
                        }
                    }
                }

                if mode == 0 {
                    Section {
                        Stepper("小时：\(offsetHours >= 0 ? "+\(offsetHours)" : "\(offsetHours)") 小时", value: $offsetHours, in: -87600...87600)
                        Stepper("分钟：\(offsetMinutes >= 0 ? "+\(offsetMinutes)" : "\(offsetMinutes)") 分钟", value: $offsetMinutes, in: -59...59)
                    } header: { Text("时区/时钟偏移") } footer: {
                        Text("常用于修正相机时区设置错误，每张照片按相对差值平移。")
                    }
                } else if mode == 1 {
                    Section {
                        DatePicker("起始时间", selection: $baseDate, displayedComponents: [.date, .hourAndMinute])
                        Stepper("每张递增：\(incrementSeconds) 秒", value: $incrementSeconds, in: 0...3600)
                    } header: { Text("批量设定时间") } footer: {
                        Text("各图库按原拍摄时间从早到晚分别递增，两个图库的项目不同可能造成时间差。")
                    }
                } else {
                    Section("老照片大致年代（仅 NAS）") {
                        Toggle("清除大致年代", isOn: $clearEstimate)
                        if !clearEstimate {
                            HStack {
                                TextField("起始年份", text: $startYearText).keyboardType(.numberPad)
                                Text("–").foregroundStyle(.secondary)
                                TextField("结束年份（可选）", text: $endYearText).keyboardType(.numberPad)
                            }
                            Picker("季节", selection: $season) {
                                ForEach(EstimateSeason.allCases) { Text($0.title).tag($0) }
                            }
                            TextField("判断依据（可选）", text: $basis)
                        }
                    }
                }

                if let issue { Text(issue).foregroundStyle(.red).font(.footnote) }
                if busy { ProgressView("正在批量更新…") }
            }
            .disabled(busy || submitted)
            .navigationTitle("批量调整时间").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(submitted ? "关闭" : "取消") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("预览") { confirm = true }.disabled(!valid)
                }
            }
            .confirmationDialog(operation + "？", isPresented: $confirm, titleVisibility: .visible) {
                Button("应用更改", role: mode == 2 && clearEstimate ? .destructive : nil) { Task { await apply() } }
                Button("取消", role: .cancel) {}
            } message: {
                Text("将修改\(summary)。" + (mode == 1 && nas ? "NAS 中已有的大致年代标注将由指定时间替代。" : ""))
            }
            .onAppear {
                owner = store.visibleScope
                editNAS = !remoteIDs.isEmpty && online
                editDevice = !localIDs.isEmpty && store.canRead
            }
            .onChange(of: store.visibleScope) { _, _ in dismiss() }
            .interactiveDismissDisabled(busy)
        }
    }

    private func apply() async {
        guard valid else { return }
        busy = true
        issue = nil
        defer { busy = false }
        let api = store.api, details = summary
        let remote = nas ? items.compactMap(\.remote) : []
        let local = device ? items.compactMap(\.local) : []
        let minutes = offsetHours * 60 + offsetMinutes
        let start = baseDate, step = incrementSeconds, offset = mode == 0
        var committed = false
        do {
            if !local.isEmpty {
                let assets = try BatchAssets.checked(local)
                if offset && (0..<assets.count).contains(where: { assets.object(at: $0).creationDate == nil }) {
                    throw NSError(domain: "LuminaDate", code: 2, userInfo: [NSLocalizedDescriptionKey: "有本机项目缺少拍摄时间，请改用指定时间。"])
                }
            }
            if !remote.isEmpty {
                guard let api else { throw TransferError.unavailable }
                let ids = remote.map(\.id)
                var request: BatchDatePayload
                if mode == 0 {
                    request = BatchDatePayload(mediaIds: ids, mode: "offset", offsetMinutes: minutes)
                } else if mode == 1 {
                    request = BatchDatePayload(mediaIds: ids, mode: "set", takenAt: start.ISO8601Format(),
                                               incrementSeconds: step)
                } else {
                    let estimate = clearEstimate ? nil : try HistoricalEstimatePayload.validated(
                        startText: startYearText, endText: endYearText,
                        season: season == .none ? nil : season.rawValue, basis: basis
                    )
                    request = BatchDatePayload(mediaIds: ids, mode: "keep", estimatedDate: .some(estimate))
                }
                request.expectedEditPages = try await api.checkMetadataTargets(remote)
                guard api.matchesAccess(store.api) && !store.offline else { throw GalleryError.expired }
                // A lost reply to an offset request must never trigger an automatic second offset.
                submitted = true
                try await api.batchDate(request)
                committed = true
            }
            if !local.isEmpty {
                guard owner == store.visibleScope else { throw GalleryError.expired }
                let assets = try BatchAssets.checked(local)
                let ordered = (0..<assets.count).map { assets.object(at: $0) }.sorted {
                    if $0.creationDate == $1.creationDate { return $0.localIdentifier < $1.localIdentifier }
                    return ($0.creationDate ?? .distantPast) < ($1.creationDate ?? .distantPast)
                }
                let dates = try ordered.enumerated().map { index, asset -> Date in
                    if !offset { return start.addingTimeInterval(TimeInterval(index * step)) }
                    guard let date = asset.creationDate else { throw GalleryError.mismatch }
                    return date.addingTimeInterval(TimeInterval(minutes * 60))
                }
                try await PHPhotoLibrary.shared().performChanges {
                    for (asset, date) in zip(ordered, dates) { PHAssetChangeRequest(for: asset).creationDate = date }
                }
                store.scheduleRefresh(work: TransferAutomation.shared.work)
            }
            if committed { await store.refreshRemote() }
            onDone((mode == 2 ? "已更新大致年代 · " : "已更新拍摄时间 · ") + details)
            dismiss()
        } catch {
            if committed { issue = "NAS 已更新，本机未修改。关闭后仅选择本机重试。" + error.localizedDescription }
            else if submitted { issue = "未收到完整 NAS 确认，本机未修改。请先刷新核对，避免重复偏移。" + error.localizedDescription }
            else { issue = error.localizedDescription }
            if submitted { await store.refreshRemote() }
            if let api { await store.handle(error, scope: api.session.scope) }
        }
    }
}

struct BatchTagAndRateSheet: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let items: [GalleryItem]
    let onDone: (String) -> Void

    @State private var owner: UUID?
    @State private var rating = 0
    @State private var allTags = [MediaTag]()
    @State private var newTag = ""
    @State private var loading = true
    @State private var busy = false
    @State private var issue: String?

    private var remoteIDs: [Int] { items.compactMap { $0.remote?.id } }

    var body: some View {
        NavigationStack {
            List {
                if remoteIDs.isEmpty || store.api == nil || store.offline {
                    ContentUnavailableView("仅支持在线 NAS 项目", systemImage: "tag.slash",
                        description: Text("批量标签与星级评分保存在 NAS 图库。所选项目中没有可操作的 NAS 照片。"))
                } else {
                    Section {
                        Text("本次仅修改 NAS \(remoteIDs.count) 项，跳过仅在本机的 \(items.count - remoteIDs.count) 项。")
                            .font(.footnote)
                    }
                    Section("批量星级评分（\(remoteIDs.count) 项）") {
                        VStack(alignment: .leading, spacing: 8) {
                            StarRatingControl(rating: rating, disabled: busy) { value in
                                rating = value
                            }
                            Button("应用评分") { Task { await applyRating() } }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.large)
                                .disabled(busy)
                        }
                    }
                    Section("批量添加新标签") {
                        HStack {
                            TextField("输入标签，如 家庭/出游", text: $newTag)
                                .textInputAutocapitalization(.never)
                            Button("打标签") { Task { await mutateTag(newTag, remove: false) } }
                                .disabled(newTag.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy)
                        }
                    }
                    if let issue { Text(issue).foregroundStyle(.red).font(.footnote) }
                    Section("对已选项目添加或移除现有标签") {
                        if loading { ProgressView() }
                        else if allTags.isEmpty { Text("暂无现有标签").foregroundStyle(.secondary) }
                        else {
                            ForEach(allTags) { tag in
                                HStack {
                                    Label(tag.path, systemImage: "tag").lineLimit(1)
                                    Spacer()
                                    Button("添加") { Task { await mutateTag(tag.path, remove: false) } }
                                        .buttonStyle(.bordered).controlSize(.small).disabled(busy)
                                    Button("移除", role: .destructive) { Task { await mutateTag(tag.path, remove: true) } }
                                        .buttonStyle(.bordered).controlSize(.small).disabled(busy)
                                }
                            }
                        }
                    }
                }
            }
            .disabled(busy)
            .interactiveDismissDisabled(busy)
            .onAppear { owner = store.visibleScope }
            .onChange(of: store.visibleScope) { _, _ in dismiss() }
            .navigationTitle("标签与评分").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() }.disabled(busy) } }
            .task { await loadTags() }
        }
    }

    private func loadTags() async {
        guard let api = store.api, !store.offline, !remoteIDs.isEmpty else { loading = false; return }
        loading = true
        defer { loading = false }
        do { allTags = try await api.fetchTags() }
        catch { issue = error.localizedDescription; await store.handle(error, scope: api.session.scope) }
    }

    private func applyRating() async {
        guard !busy, let api = store.api, !store.offline, owner == store.visibleScope, !remoteIDs.isEmpty else { return }
        busy = true; issue = nil
        defer { busy = false }
        do {
            let pages = try await api.checkMetadataTargets(items.compactMap(\.remote))
            guard api.matchesAccess(store.api), !store.offline else { throw GalleryError.expired }
            try await api.batchRate(remoteIDs, rating: rating, expectedEditPages: pages)
            await store.refreshRemote()
            onDone("已为 \(remoteIDs.count) 项设置 \(rating) 星评分")
            dismiss()
        } catch {
            issue = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }

    private func mutateTag(_ raw: String, remove: Bool) async {
        let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, !busy, let api = store.api, !store.offline, owner == store.visibleScope, !remoteIDs.isEmpty else { return }
        busy = true; issue = nil
        defer { busy = false }
        do {
            let pages = try await api.checkMetadataTargets(items.compactMap(\.remote))
            guard api.matchesAccess(store.api), !store.offline else { throw GalleryError.expired }
            try await api.batchTag(remoteIDs, tagPath: clean, remove: remove, expectedEditPages: pages)
            await store.refreshRemote()
            newTag = ""
            allTags = (try? await api.fetchTags()) ?? allTags
            onDone(remove ? "已从 \(remoteIDs.count) 项移除「\(clean)」" : "已为 \(remoteIDs.count) 项添加「\(clean)」")
        } catch {
            issue = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }
}

struct TagsManagerView: View {
    @Environment(GalleryStore.self) private var store
    @State private var tags = [MediaTag]()
    @State private var loading = true
    @State private var newPath = ""
    @State private var deleting: MediaTag?
    @State private var renaming: MediaTag?
    @State private var renameText = ""
    @State private var busy = false
    @State private var issue: String?

    var body: some View {
        List {
            if store.api?.session.isReadOnly != true {
                Section("新建标签") {
                    HStack {
                        TextField("多级标签，例如 风景/海边", text: $newPath)
                            .textInputAutocapitalization(.never)
                        Button("创建") { Task { await create() } }
                            .disabled(newPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy || store.offline)
                    }
                }
            }
            if let issue { Text(issue).foregroundStyle(.red).font(.footnote) }
            Section("全部标签（\(tags.count)）") {
                if loading {
                    ProgressView("正在载入标签…")
                } else if tags.isEmpty {
                    ContentUnavailableView("还没有标签", systemImage: "tag",
                        description: Text("在上方输入标签路径，支持用斜杠创建多级标签。"))
                } else {
                    ForEach(tags) { tag in
                        NavigationLink {
                            AlbumPhotos(link: AlbumLink(
                                id: "tag-\(tag.id)",
                                title: tag.path,
                                count: tag.itemCount ?? 0,
                                symbol: "tag",
                                filter: ["tagPath": tag.path]
                            ))
                        } label: {
                            HStack {
                                Label(tag.path, systemImage: "tag")
                                Spacer()
                                Text("\(tag.itemCount ?? 0) 项")
                                    .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                            }
                        }
                        .swipeActions(edge: .trailing) {
                            if store.api?.session.isReadOnly != true {
                                Button("删除", role: .destructive) { deleting = tag }
                                Button("重命名") {
                                    renaming = tag
                                    renameText = tag.path
                                }.tint(.teal)
                            }
                        }
                    }
                }
            }
        }
        .navigationTitle("NAS 标签管理")
        .confirmationDialog("删除标签？", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }), presenting: deleting) { tag in
            Button("删除「\(tag.path)」", role: .destructive) { Task { await delete(tag) } }
        } message: { _ in Text("将从关联照片上移除此标签。") }
        .refreshable { await load() }
        .task { await load() }
        .alert("重命名标签", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("新标签路径", text: $renameText)
            Button("取消", role: .cancel) { renaming = nil }
            Button("保存") {
                if let target = renaming { Task { await rename(target) } }
            }
        } message: {
            Text("子标签路径将自动同步更新。")
        }
    }

    private func load() async {
        guard let api = store.api, !store.offline else { loading = false; return }
        loading = true; issue = nil
        defer { loading = false }
        do {
            let fresh = try await api.fetchTags()
            if api.matchesAccess(store.api) { tags = fresh }
        }
        catch { issue = error.localizedDescription; await store.handle(error, scope: api.session.scope) }
    }

    private func create() async {
        let clean = newPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, let api = store.api else { return }
        busy = true; issue = nil
        defer { busy = false }
        do {
            let fresh = try await api.createTag(path: clean)
            guard api.matchesAccess(store.api) else { return }
            tags = fresh
            newPath = ""
        } catch {
            issue = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }

    private func rename(_ tag: MediaTag) async {
        let clean = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, let api = store.api else { return }
        busy = true; issue = nil
        defer { busy = false; renaming = nil }
        do {
            let fresh = try await api.updateTag(id: tag.id, path: clean)
            guard api.matchesAccess(store.api) else { return }
            tags = fresh
        } catch {
            issue = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }

    private func delete(_ tag: MediaTag) async {
        guard let api = store.api else { return }
        busy = true; issue = nil
        defer { busy = false }
        do {
            let fresh = try await api.deleteTag(id: tag.id)
            guard api.matchesAccess(store.api) else { return }
            tags = fresh
        } catch {
            issue = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }
}
