import SwiftUI

enum SearchJournal {
    static func url(_ scope: UUID?) -> URL {
        URL.applicationSupportDirectory.appending(path: "Search-\(scope?.uuidString ?? "phone").json")
    }
    static func erase(_ scope: UUID) { try? FileManager.default.removeItem(at: url(scope)) }
    static func read(_ scope: UUID?) -> SearchHistory {
        guard let data = try? Data(contentsOf: url(scope)) else { return SearchHistory() }
        return (try? JSONDecoder().decode(SearchHistory.self, from: data)) ?? SearchHistory()
    }
    static func write(_ history: SearchHistory, scope: UUID?) throws {
        try FileManager.default.createDirectory(at: URL.applicationSupportDirectory, withIntermediateDirectories: true)
        var target = url(scope)
        try JSONEncoder().encode(history).write(to: target, options: [.atomic, .completeFileProtection])
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try? target.setResourceValues(flags)
    }
}

struct OCRCaption: View {
    let hit: OCRHit
    private var caption: AttributedString {
        var middle = AttributedString(hit.match)
        middle.foregroundColor = .black
        middle.backgroundColor = .yellow
        return AttributedString(hit.before) + middle + AttributedString(hit.after)
    }
    var body: some View {
        Text(caption).font(.caption.weight(.medium)).lineLimit(2).foregroundStyle(.white)
            .frame(maxWidth: .infinity, alignment: .leading).padding(5).background(.black.opacity(0.72))
            .allowsHitTesting(false)
    }
}

@MainActor @Observable
final class PhotoSearch {
    var draft = SearchPreset()
    var history = SearchHistory()
    var grid = GridSnapshot()
    var highlight = [String: OCRHit]()
    var availability = [Int: OfflineAvailability]()
    var missingFaceCounts = 0
    var loading = false
    var error: String?
    var started = false
    var more: Int { page?.remaining ?? 0 }
    var earlierPages: Int { page?.start ?? 0 }
    private var job: Task<Void, Never>?
    private var page: GalleryPage?
    private var remote = [RemotePhoto]()
    private var localHits = Set<String>()
    private var owner: UUID?
    private(set) var checkedNAS = false
    var localCount: Int { localHits.count }
    var remoteCount: Int { checkedNAS ? (page?.ids.count ?? remote.count) : 0 }

    func restore(_ store: GalleryStore) {
        owner = store.visibleScope
        history = SearchJournal.read(owner)
        if !store.canRead && owner != nil { draft.mode = 1 }
    }

    func persist() {
        do { try SearchJournal.write(history, scope: owner) }
        catch { self.error = "无法保存本机搜索记录。" }
    }

    func cancel() {
        job?.cancel()
        loading = false
    }

    func reset() {
        cancel()
        error = nil
        started = false
        missingFaceCounts = 0
        checkedNAS = false
        page = nil
        grid = GridSnapshot()
        highlight = [:]
        availability = [:]
        remote = []
        localHits = []
    }

    func selection(_ store: GalleryStore) -> SelectionSource {
        SelectionSource(title: (store.offline ? "全部离线搜索结果" : "全部搜索结果") + " · " + draft.title) { [self] span, progress in
            guard !loading, owner == store.visibleScope, error == nil else { throw TransferError.unavailable }
            if let page {
                guard let api = store.api, !store.offline else { throw TransferError.unavailable }
                let query = draft, hits = localHits
                let all = try await api.complete(page, progress: progress)
                guard owner == store.visibleScope, api.matchesAccess(store.api), query == draft, !loading else { throw GalleryError.invalid }
                let items = try await Task.detached { [local = store.local, index = store.insights.records] in
                    let full = SearchBatch.combine(local: local, localHits: hits, remote: all, mode: query.mode,
                                                   index: index, keywords: PhotoQuery(query.text).keywords)
                    return try span.filter(full.results)
                }.value
                guard owner == store.visibleScope, api.matchesAccess(store.api), query == draft, !loading else { throw GalleryError.invalid }
                return items
            }
            return try await Task.detached { [items = grid.items] in try span.filter(items) }.value
        }
    }

    func nextPage(_ store: GalleryStore, newer: Bool) async {
        if !loading { run(store, append: true, newer: newer) }
        await job?.value
    }

    func run(_ store: GalleryStore, append: Bool = false, typing: Bool = false, newer: Bool = false) {
        if append {
            guard !loading && (newer ? earlierPages : more) > 0 else { return }
        } else { reset() }
        let value = draft
        guard !value.title.isEmpty, owner == store.visibleScope, !typing || value.canPreview(offline: store.offline) else { return }
        if !append && !typing && !store.hasUnlockedFolders {
            history.record(value)
            persist()
        }
        let api = store.api
        loading = true
        error = nil
        job = Task {
            defer { if !Task.isCancelled { loading = false } }
            do {
                if typing { try await Task.sleep(for: .milliseconds(280)) }
                let parsed = PhotoQuery(value.text)
                if parsed.conditions.backup != nil && (parsed.nasOnly || !value.facets.isEmpty) {
                    self.error = String(localized: "独立备份按本机上传回执判断，不能与 NAS 专属条件合并。请移除其中一类条件。")
                    return
                }
                if parsed.nasOnly && value.mode == 0 {
                    self.error = "星级、RAW 和待整理需要在 NAS 中搜索。请切换到 NAS 或全部来源。"
                    return
                }
                if !append && value.localScope && store.canRead {
                    let albums = Dictionary(uniqueKeysWithValues: store.intelligence.localTopics.map { ($0.topic, $0.link.members ?? []) })
                    let membership = try await AlbumMembership.resolve(store.localAlbums, needed: parsed.conditions.needsAlbums)
                    let (ids, incomplete) = await Task.detached(priority: .userInitiated) { [local = store.local, index = store.insights.records] in
                        let missing = parsed.conditions.needsFaces ? local.lazy.filter {
                            !$0.video && (index[$0.id]?.faceCount == nil || index[$0.id]?.modified != $0.modified)
                        }.count : 0
                        let ids = parsed.localIDs(local, albums: albums, index: index, membership: membership)
                        return (ids, missing)
                    }.value
                    try Task.checkCancellation()
                    guard owner == store.visibleScope, api?.matchesAccess(store.api) != false, value == draft else { return }
                    missingFaceCounts = incomplete
                    localHits = ids
                    remote = value.mode == 0 ? store.remote : []
                    await display(store, value: value, parsed: parsed)
                }
                try Task.checkCancellation()
                guard value.mode != 0 else {
                    if !store.canRead { self.error = "当前没有本机照片访问权限。" }
                    return
                }
                if parsed.conditions.backup != nil {
                    if !value.localScope || !store.canRead {
                        self.error = "独立备份按本机上传回执判断，请切换到本机并允许访问照片。"
                    }
                    return
                }
                guard let api else { throw TransferError.unavailable }
                // A draft started offline must never become a network request on reconnect.
                if typing && !store.offline { reset(); return }
                if store.offline {
                    try await showOffline(store, value: value, parsed: parsed, api: api)
                    return
                }
                let refined: Set<Int>?
                if !append && !parsed.conditions.remote.isEmpty {
                    struct Allowed: Decodable { let ids: [Int] }
                    let response: Allowed = try await api.get("mobile/search-conditions", parsed.conditions.remote)
                    refined = Set(response.ids)
                } else { refined = nil }
                try Task.checkCancellation()
                guard owner == store.visibleScope, api.matchesAccess(store.api), value == draft else { return }
                if value.mode == 2 {
                    var filters = parsed.filter
                    let subject = filters.removeValue(forKey: "search") ?? value.text
                    var aiParams = ["q": subject, "limit": "60"]
                    for key in ["libraryId", "folderPath", "includeSubfolders"] {
                        if let v = filters[key] ?? value.filter[key] { aiParams[key] = v }
                    }
                    let response: Discovery.Results = try await api.get("ai/search", aiParams)
                    guard api.matchesAccess(store.api), !Task.isCancelled else { return }
                    let eligible = filters.isEmpty ? nil : Set(try await api.selection(filters).ids)
                    try Task.checkCancellation()
                    guard owner == store.visibleScope, api.matchesAccess(store.api), value == draft else { return }
                    remote = response.items.map(\.media).filter {
                        eligible?.contains($0.id) != false && refined?.contains($0.id) != false
                    }
                } else {
                    var next: GalleryPage
                    if append, let page { next = page }
                    else {
                        next = try await api.selection(value.filter)
                        if let refined {
                            next = GalleryPage(ids: next.ids.filter(refined.contains), filter: next.filter)
                        }
                    }
                    try Task.checkCancellation()
                    let batch = try await api.items(newer ? next.newer : next)
                    try Task.checkCancellation()
                    guard owner == store.visibleScope, api.matchesAccess(store.api), value == draft else { return }
                    remote = try next.merge(batch, with: append ? remote : [], newer: newer)
                    page = next
                }
                checkedNAS = true
                await display(store, value: value, parsed: parsed)
            } catch {
                guard !Task.isCancelled, owner == store.visibleScope, api?.matchesAccess(store.api) != false, value == draft else { return }
                if let api, await store.offlineAfterSearchFailure(error, session: api.session) {
                    do { try await showOffline(store, value: value, parsed: PhotoQuery(value.text), api: api) }
                    catch { if !Task.isCancelled { self.error = error.localizedDescription } }
                    return
                }
                if case GalleryError.unavailable(404) = error, !PhotoQuery(value.text).conditions.remote.isEmpty {
                    self.error = "当前 NAS 不支持组合条件，请升级相册服务或仅查本机。"
                } else { self.error = error.localizedDescription }
                if let api { await store.handle(error, scope: api.session.scope) }
            }
        }
    }

    private func showOffline(_ store: GalleryStore, value: SearchPreset, parsed: PhotoQuery, api: GalleryAPI) async throws {
        guard store.offline, api.session.scope == owner, api.matchesAccess(store.api),
              !api.session.isLocked, let cache = store.cache else { throw GalleryError.expired }
        guard value.mode != 2, !parsed.requiresNAS, value.filter["personId"] == nil else {
            error = "人物、相册归属和 AI 搜索需要连接 NAS。离线时可搜索日期、地点、文件名、标签和收藏。"
            return
        }
        let saved = store.savedOriginals
        guard let matches = await WallComputation.run({ [cached = store.remote, trashed = store.trashedIDs, pending = store.favorites.changes] in
            try parsed.offline(cached: cached, saved: saved, trashed: trashed, location: value.filter["location"], pending: pending)
        }) else { throw CancellationError() }
        let labels = try await cache.availability(matches, saved: saved)
        try Task.checkCancellation()
        guard !api.session.isLocked, api.matchesAccess(store.api), value == draft, store.offline else { return }
        remote = matches
        availability = labels
        page = nil
        checkedNAS = true
        await display(store, value: value, parsed: parsed)
    }

    private func display(_ store: GalleryStore, value: SearchPreset, parsed: PhotoQuery) async {
        let access = store.api
        let (result, hits) = await Task.detached(priority: .userInitiated) {
            [local = store.local, localHits, remote, index = store.insights.records] in
            let batch = SearchBatch.combine(local: local, localHits: localHits, remote: remote, mode: value.mode,
                                            index: index, keywords: parsed.keywords)
            return (GridSnapshot(batch.results, tail: Set(remote.suffix(36).map(\.id))), batch.excerpts)
        }.value
        guard !Task.isCancelled, store.visibleScope == owner, access?.matchesAccess(store.api) != false, value == draft else { return }
        grid = result
        highlight = hits
        started = true
    }
}

struct SearchOptions: View {
    @Environment(GalleryStore.self) private var store
    @Bindable var model: PhotoSearch
    let years: [AlbumLink]
    var focus: FocusState<Bool>.Binding
    /// The page supplies a system search field (iOS 26 search tab), so skip the inline one.
    var nativeField = false
    @State private var smart: SmartRule?
    private var value: SearchPreset { model.draft }
    private var query: String { value.text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if !nativeField { field }
            if store.api != nil {
                Picker("搜索范围", selection: Binding(get: { value.mode }, set: { mode in
                    model.draft.mode = mode
                    if mode != 3 && mode != 1 { model.draft.facets = [] }
                    model.reset()
                })) {
                    Text("全部").tag(3)
                    Text("本机").tag(0)
                    Text("NAS").tag(1)
                    Text("AI 语义").tag(2)
                }.pickerStyle(.segmented)
            }
            if store.offline && value.mode != 0 {
                VStack(alignment: .leading, spacing: 4) {
                    Text("离线搜索 · 仅本账号已下载或已缓存的记录，标签和收藏以上次同步为准。")
                    if !model.availability.isEmpty {
                        Text([OfflineAvailability.original, .preview, .network].map { kind in
                            "\(kind.rawValue) \(model.availability.values.filter { $0 == kind }.count)"
                        }.joined(separator: " · "))
                    }
                }.font(.footnote).foregroundStyle(.secondary)
            } else if value.mode != 0 {
                Text(value.mode == 2 ? "提交到 NAS 的 AI 索引，最多 60 项。" : "点搜索才会将条件发送到当前 NAS。")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if !value.title.isEmpty {
                ConditionBar(model: model) { focus.wrappedValue = false }
                if value.mode != 0 && !store.offline && !model.started && !model.loading {
                    Button(action: submit) {
                        Label(value.submitLabel, systemImage: "magnifyingglass")
                            .frame(maxWidth: .infinity, minHeight: 32)
                    }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("explore.submitDraft")
                }
                scopeNotes
                if value.mode != 2 {
                    Button("存为智能相册", systemImage: "wand.and.stars") {
                        focus.wrappedValue = false
                        smart = SmartRule(title: value.title, search: value)
                    }.font(.footnote.weight(.medium))
                        .sheet(item: $smart) { rule in SmartRuleEditor(rule: rule) }
                }
            }
            if focus.wrappedValue || !model.started {
                suggestions
                if value.title.isEmpty { journal }
            }
            // Progress is only news while recognition runs. Otherwise it lives in 图库分析, and the
            // empty-result recovery below still offers to continue recognition.
            if (value.mode == 0 || value.mode == 3) && store.canRead
                && (store.insights.running || store.intelligence.running) {
                NavigationLink {
                    InsightPanel()
                } label: {
                    ViewThatFits(in: .horizontal) {
                        HStack { textProgress; Spacer(); topicProgress; Image(systemName: "chevron.right") }
                        HStack {
                            VStack(alignment: .leading, spacing: 5) { textProgress; topicProgress }
                            Spacer()
                            Image(systemName: "chevron.right")
                        }
                    }.font(.footnote).frame(minHeight: 44)
                        .accessibilityElement(children: .combine).accessibilityHint("查看图库分析与识别进度")
                }
            }
            if let error = model.error {
                VStack(alignment: .leading, spacing: 6) {
                    Label(error, systemImage: "exclamationmark.triangle").font(.callout).foregroundStyle(.secondary)
                    if !store.canRead && value.mode == 0 {
                        PhotoAccessLink(text: "管理本机照片访问权限")
                    } else {
                        Button("重新搜索", action: submit).buttonStyle(.bordered)
                    }
                    if value.mode != 0 && store.canRead && !query.isEmpty {
                        Button("仅在本机搜索") { model.draft.mode = 0; model.draft.facets = []; submit() }
                            .buttonStyle(.bordered)
                    }
                }
            }
            if model.loading && !model.started { ProgressView("搜索中").frame(maxWidth: .infinity) }
            else if model.started {
                Text(scopeSummary).font(.footnote).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true).accessibilityLabel("已查询范围，" + scopeSummary)
                if model.grid.items.isEmpty && !model.loading && model.error == nil { recovery }
                else if !model.grid.items.isEmpty {
                    Text("已显示 \(model.grid.items.count) 项" + (value.mode == 3 ? " · 相同原件已合并" : ""))
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
        }
    }

    private var field: some View {
        HStack {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField(value.mode == 2 ? "海边的日落" : value.mode == 1 ? "文件名、标签或地点" : "日期、场景、图片中的文字", text:
                Binding(get: { value.text }, set: { text in
                    model.draft.text = text
                    model.run(store, typing: true)
                }))
                .focused(focus).submitLabel(.search).onSubmit(submit).accessibilityIdentifier("explore.query")
            if !value.title.isEmpty {
                Button("清空", systemImage: "xmark.circle.fill") {
                    model.draft.text = ""; model.draft.facets = []; model.reset()
                }.labelStyle(.iconOnly).foregroundStyle(.secondary).frame(minWidth: 44, minHeight: 44)
            }
            Button("搜索", action: submit).disabled(value.title.isEmpty).frame(minHeight: 44)
                .fixedSize(horizontal: true, vertical: false)
        }.disabled(!store.canRead && store.api == nil)
            .padding(.horizontal, 13).padding(.vertical, 3)
            .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: GalleryStyle.corner))
    }

    private var textProgress: some View {
        let index = store.insights
        return Label(index.eligibleCount > 0 ? "文字识别 \(index.ocrCount)/\(index.eligibleCount)" : "文字识别进度",
                     systemImage: "text.viewfinder")
    }

    private var topicProgress: some View {
        let index = store.intelligence
        return Text(index.total > 0 ? "主题 \(max(0, index.completed - index.skipped))/\(index.total)" : "查看主题识别")
    }

    private var scopeSummary: String {
        var fields = [String]()
        if value.localScope {
            if store.canRead {
                fields.append((store.status == .limited ? "本机已授权范围 " : "本机 ") + "\(model.localCount) 项")
            } else { fields.append("本机未授权") }
        } else if value.mode == 3 { fields.append("人物或地点条件仅查 NAS") }
        if model.checkedNAS { fields.append("\(value.mode == 2 ? "AI 语义" : "NAS") \(model.remoteCount) 项") }
        else if store.api != nil { fields.append(model.loading && value.mode != 0 ? "正在查询 NAS" : "尚未查询 NAS") }
        return fields.joined(separator: " · ")
    }

    @ViewBuilder private var recovery: some View {
        let pendingText = value.localScope && store.canRead && store.insights.ocrCount < store.insights.eligibleCount
        let pendingTopics = value.localScope && store.canRead && store.intelligence.completed < store.intelligence.total
        VStack(alignment: .leading, spacing: GalleryStyle.gutter) {
            Label("暂未找到符合条件的照片", systemImage: "magnifyingglass").font(.headline)
            if model.more > 0 {
                Text("还有 NAS 结果未加载，可继续查看。").font(.subheadline)
            }
            if let wider = value.relaxed {
                Button("减少条件，搜索「\(wider.title)」") { model.draft = wider; submit() }
                    .multilineTextAlignment(.leading)
            }
            if value.mode == 0, PhotoQuery(value.text).conditions.backup == nil, let api = store.api, !store.offline {
                Button("同时搜索 \(api.session.displayName) 的 NAS 图库", systemImage: "externaldrive") {
                    model.draft.mode = 3
                    submit()
                }
            } else if value.mode != 0, store.canRead, !query.isEmpty, !value.localScope {
                Button("在本机搜索「\(query)」") { model.draft.mode = 0; model.draft.facets = []; submit() }
            }
            if pendingText || pendingTopics {
                Text("本机识别尚未完成，部分照片可能还搜不到。").font(.subheadline).foregroundStyle(.secondary)
                NavigationLink { InsightPanel() } label: {
                    Label(pendingText ? "继续文字与画质识别" : "查看主题识别进度", systemImage: "text.viewfinder")
                }
            }
            if value.localScope && store.status == .limited { PhotoAccessLink(text: "扩大照片访问范围") }
            Button("重新输入") {
                model.draft.text = ""
                model.draft.facets = []
                model.reset()
                focus.wrappedValue = true
            }
        }.buttonStyle(.bordered).frame(maxWidth: .infinity, alignment: .leading)
            .padding(GalleryStyle.inset)
            .background(Color(uiColor: .secondarySystemBackground), in: .rect(cornerRadius: GalleryStyle.corner))
    }

    private func submit() {
        focus.wrappedValue = false
        model.run(store)
    }

    @ViewBuilder private var scopeNotes: some View {
        let conditions = PhotoQuery(value.text).conditions
        VStack(alignment: .leading, spacing: 4) {
            if conditions.backup != nil {
                Text("独立备份条件仅按本机原件的有效回执筛选。未独立备份包含暂无核验记录的项目。")
            }
            if conditions.filed != nil {
                Text("相册归属仅统计可访问的普通相册，不计系统分类和智能相册。")
            }
            if conditions.family {
                Text("家人指本机相册名含「家人、家庭、全家、家族、Family」的项目，或 NAS 家庭共享相册中的项目。")
            }
            if conditions.night { Text("晚上按本机时区 18 点至次日 6 点前筛选。") }
            if conditions.minimumBytes != nil { Text("只纳入已知原件大小的项目，1 GB 按 10 亿字节计算。") }
            if conditions.screenshotsOrChat {
                Text("按截图标记、微信来源相册或已记录的文件名判断。微信来源相册不计入手动整理。")
            }
            if conditions.needsFaces {
                Text(conditions.group ? "合照指识别到至少两张人脸的照片。" : "有人物指识别到至少一张人脸的照片。")
                if model.missingFaceCounts > 0 && value.localScope {
                    NavigationLink("还有 \(model.missingFaceCounts) 张未识别人数，继续分析") { InsightPanel() }
                }
            }
            if conditions.city != nil && value.localScope {
                Text("本机城市按照片位置离线估算。")
            }
        }.font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private var suggestions: some View {
        let part = value.text.last?.isWhitespace == true ? "" : String(query.split(whereSeparator: \.isWhitespace).last ?? "")
        let words = ["4星以上", "RAW", "待整理", "照片", "今天", "昨天", "上个月", "去年", "收藏", "实况", "视频", "截图", "最近3个月",
                     "未加入相册", "未独立备份", "未收藏", "晚上", "有人物", "1GB以上", "家人", "合照", "模糊", "过暗", "闭眼"]
            + years.map(\.title) + SceneTopic.allCases.map(\.rawValue)
        let existing = Set(value.tokens)
        let list = words.filter { !existing.contains($0) && (part.isEmpty || $0.localizedStandardContains(part)) }.prefix(14)
        ScrollView(.horizontal) {
            HStack(spacing: 7) {
                if value.mode == 1 || value.mode == 3 {
                    ForEach(choices(store.discovery.people, part)) { facet($0, key: "personId", part: part) }
                    ForEach(choices(store.discovery.cities, part)) { facet($0, key: "location", part: part) }
                }
                ForEach(list, id: \.self) { word in
                    Button {
                        model.draft.text = replacingLast(part, with: word)
                        model.run(store, typing: true)
                    } label: { Chip(title: word, selected: false) }
                }
            }.buttonStyle(.plain)
        }.scrollIndicators(.hidden)
    }

    private func choices(_ links: [AlbumLink], _ part: String) -> [AlbumLink] {
        Array(links.lazy.filter { part.isEmpty || $0.title.localizedStandardContains(part) }.prefix(6))
    }

    private func replacingLast(_ part: String, with word: String) -> String {
        let prefix = part.isEmpty || value.text.last?.isWhitespace == true ? value.text : String(value.text.dropLast(part.count))
        let result = (prefix + word).trimmingCharacters(in: .whitespacesAndNewlines)
        return result.isEmpty ? "" : result + " "
    }

    private func facet(_ link: AlbumLink, key: String, part: String) -> some View {
        Button {
            guard let id = link.filter[key] else { return }
            model.draft.text = replacingLast(part, with: "")
            model.draft.facets.removeAll { $0.name == key }
            model.draft.facets.append(.init(label: link.title, name: key, value: id))
            model.run(store, typing: true)
        } label: {
            Chip(title: link.title, selected: false, symbol: link.symbol)
        }
    }

    @ViewBuilder private var journal: some View {
        if !model.history.saved.isEmpty { historyRow(model.history.saved, saved: true) }
        if !model.history.recent.isEmpty { historyRow(model.history.recent, saved: false) }
    }

    private func historyRow(_ entries: [SearchPreset], saved: Bool) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack {
                Text(saved ? "已保存的搜索" : "最近搜索").font(.headline)
                Spacer()
                if !saved {
                    Button("清空记录") { model.history.recent = []; model.persist() }.font(.footnote)
                }
            }
            ScrollView(.horizontal) {
                HStack {
                    ForEach(entries, id: \.self) { entry in
                        Button {
                            model.reset()
                            model.draft = entry
                            if entry.mode == 0 { submit() }
                            else { model.run(store, typing: true) }
                        } label: {
                            Chip(title: entry.scopeLabel + " · " + entry.title, selected: false)
                        }.contextMenu {
                            Button("移除", systemImage: "trash", role: .destructive) {
                                if saved { model.history.pin(entry) }
                                else { model.history.recent.removeAll { $0 == entry } }
                                model.persist()
                            }
                        }
                    }
                }.buttonStyle(.plain)
            }.scrollIndicators(.hidden)
        }
    }
}
