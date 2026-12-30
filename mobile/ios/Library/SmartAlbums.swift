import SwiftUI

enum RuleBook {
    private static func file(_ scope: UUID?) -> URL {
        let name = scope.map { "SmartSearch-\($0.uuidString).json" } ?? "LocalSmartAlbums.json"
        return URL.applicationSupportDirectory.appending(path: name)
    }
    static func erase(_ scope: UUID) throws {
        let url = file(scope)
        if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
    }
    static func load(_ scope: UUID? = nil) throws -> [SmartRule] {
        let url = file(scope)
        guard FileManager.default.fileExists(atPath: url.path) else { return [] }
        return try JSONDecoder().decode([SmartRule].self, from: Data(contentsOf: url))
    }
    static func set(_ rule: SmartRule, removing: Bool = false, scope: UUID? = nil) throws {
        let url = file(scope)
        var all = try load(scope)
        if removing { all.removeAll { $0.id == rule.id } }
        else if let i = all.firstIndex(where: { $0.id == rule.id }) { all[i] = rule }
        else { all.insert(rule, at: 0) }
        var target = url
        try FileManager.default.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(all).write(to: target, options: [.atomic, .completeFileProtection])
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try? target.setResourceValues(flags)
    }
}

struct SmartAlbums: View {
    @Environment(GalleryStore.self) private var store
    @State private var local = [SmartRule]()
    @State private var dynamic = [SmartRule]()
    @State private var counts = [UUID: Int]()
    @State private var remote = [RemoteRules.Album]()
    @State private var editor: SmartRule?
    @State private var issue: String?
    @State private var deletion: RemoteRules.Album?
    @State private var change = 0
    private var version: String {
        "\(change)-\(store.revision)-\(store.insights.revision)-\(store.intelligence.completed)"
    }

    var body: some View {
        List {
            Section {
                if store.canRead || store.api != nil {
                    Button("新建智能相册", systemImage: "plus.circle.fill") { editor = SmartRule() }
                } else {
                    Button("设置照片权限或连接 NAS", systemImage: "photo.badge.plus") { store.tab = .account }
                }
            } footer: {
                Text("保存一组条件，符合条件的新照片会自动出现。移除规则会保留所有原件。")
            }
            if let issue { Text(issue).foregroundStyle(.secondary) }
            if let scope = store.visibleScope, !dynamic.isEmpty {
                Section("此账号的动态搜索 · \(dynamic.count)") {
                    ForEach(dynamic) { rule in
                        NavigationLink {
                            ExploreHome(searchOnly: true, smartSearch: rule.search, smartScope: scope)
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(rule.title)
                                Text(rule.search.scopeLabel + " · " + rule.search.title).font(.caption).foregroundStyle(.secondary)
                            }
                        }.swipeActions(allowsFullSwipe: false) {
                            Button("移除", role: .destructive) {
                                do { try RuleBook.set(rule, removing: true, scope: scope); change += 1 }
                                catch { issue = error.localizedDescription }
                            }
                            Button("修改") { editor = rule }.tint(.indigo)
                        }
                    }
                }
            }
            if store.canRead {
                Section(local.isEmpty ? "从模板开始" : "本机 · \(local.count)") {
                    if local.isEmpty {
                        ForEach(["收藏 实况", "今年 视频", "截图", "宠物"], id: \.self) { example in
                            Button { editor = SmartRule(title: example, search: SearchPreset(text: example)) } label: {
                                HStack {
                                    Label(example, systemImage: "wand.and.stars")
                                    Spacer()
                                    Image(systemName: "plus").imageScale(.small)
                                }
                            }
                        }
                    }
                    ForEach(local) { rule in
                        let count = counts[rule.id] ?? 0
                        NavigationLink {
                            AlbumPhotos(link: AlbumLink(id: rule.id.uuidString, title: rule.title,
                                                        count: count, symbol: "wand.and.stars", smart: rule))
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                LabeledContent(rule.title, value: "\(count) 项")
                                Text(rule.search.title + (rule.recent > 0 ? " · 最近 \(rule.recent) 天" : ""))
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }.swipeActions(allowsFullSwipe: false) {
                            Button("移除", role: .destructive) {
                                do { try RuleBook.set(rule, removing: true); change += 1 }
                                catch { issue = error.localizedDescription }
                            }
                            Button("修改") { editor = rule }.tint(.indigo)
                        }.contextMenu { Button("修改条件") { editor = rule } }
                    }
                }
            } else if store.api != nil { Text("允许照片访问后可添加本机规则。").foregroundStyle(.secondary) }
            if store.api != nil {
                Section("NAS · \(remote.count)") {
                    ForEach(remote) { rule in
                        NavigationLink {
                            AlbumPhotos(link: AlbumLink(id: "smart.\(rule.id)", title: rule.name, count: rule.itemCount,
                                                        symbol: "sparkles", filter: rule.query))
                        } label: { LabeledContent(rule.name, value: "\(rule.itemCount) 项") }
                            .swipeActions(allowsFullSwipe: false) {
                                if store.api?.session.isReadOnly != true {
                                    Button("移除", role: .destructive) { deletion = rule }
                                }
                            }
                    }
                }
            }
        }
        .navigationTitle("智能相册")
        .task(id: version) {
            do {
                let rules = try RuleBook.load()
                dynamic = []
                if let scope = store.visibleScope { dynamic = try RuleBook.load(scope) }
                let topics = Dictionary(uniqueKeysWithValues: store.intelligence.localTopics.map { ($0.topic, $0.link.members ?? []) })
                let needsAlbums = rules.contains { PhotoQuery($0.search.text).conditions.needsAlbums }
                let membership = try await AlbumMembership.resolve(store.localAlbums, needed: needsAlbums)
                let values = await Task.detached(priority: .utility) { [photos = store.local, index = store.insights.records] in
                    var result = [UUID: Int]()
                    for rule in rules { result[rule.id] = rule.matches(photos, topics: topics, index: index, membership: membership).count }
                    return result
                }.value
                guard !Task.isCancelled else { return }
                local = rules
                counts = values
            } catch { issue = "读取本机规则失败，原文件已保留。" }
        }
        .task(id: "\(change).\(store.revision)") { await loadRemote() }
        .onReceive(NotificationCenter.default.publisher(for: .NSCalendarDayChanged)) { _ in change += 1 }
        .sheet(item: $editor, onDismiss: { change += 1 }) { rule in
            SmartRuleEditor(rule: rule, editing: (local + dynamic).contains { $0.id == rule.id })
        }
        .refreshable { change += 1 }
        .alert("移除 NAS 智能相册？", isPresented: Binding(get: { deletion != nil }, set: { if !$0 { deletion = nil } }),
               presenting: deletion) { rule in
            Button("移除规则", role: .destructive) { Task { await loadRemote(remove: rule.id) } }
            Button("取消", role: .cancel) {}
        } message: { Text("「\($0.name)」会从 NAS 上移除，其他成员也会看到这项变更。照片会保留。") }
    }

    private func loadRemote(remove: Int? = nil) async {
        guard let api = store.api else { return }
        do {
            if let remove { _ = try await api.mutate("smart-albums/\(remove)", [String: String](), method: "DELETE") }
            let rules: RemoteRules = try await api.get("smart-albums")
            guard !Task.isCancelled, store.visibleScope == api.session.scope else { return }
            remote = rules.smartAlbums
            issue = nil
        } catch {
            if !Task.isCancelled { remote = []; issue = error.localizedDescription }
            await store.handle(error, scope: api.session.scope)
        }
    }
}

struct SmartRuleEditor: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State var rule: SmartRule
    var editing = false
    @State private var network = false
    @State private var accountBound = false
    @State private var owner: UUID?
    private var canBind: Bool {
        store.visibleScope != nil && PhotoQuery(rule.search.text).conditions.backup == nil
    }
    @State private var library = ""
    @State private var issue: String?
    @State private var busy = false
    private var title: String { rule.title.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var localOnly: Bool {
        let conditions = PhotoQuery(rule.search.text).conditions
        return conditions.backup != nil || conditions.family || conditions.person ||
            conditions.night || conditions.unfavorited || conditions.screenshotsOrChat ||
            conditions.filed == true
    }
    private var canWriteNAS: Bool { store.api != nil && !store.offline && store.api?.session.isReadOnly != true }
    private var lockedToNAS: Bool { !rule.search.facets.isEmpty || !store.canRead }
    private var ready: Bool {
        !busy && !title.isEmpty && title.utf16.count <= 80 && (!rule.search.title.isEmpty || rule.recent > 0) &&
            (accountBound ? canBind && owner == store.visibleScope && rule.recent == 0 :
             network ? canWriteNAS && !localOnly : !lockedToNAS)
    }
    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("相册名称", text: $rule.title)
                    if !editing && canBind {
                        Toggle("此账号的动态搜索", isOn: $accountBound)
                            .disabled(rule.recent != 0)
                    }
                    if accountBound {
                        Picker("每次打开时检索", selection: $rule.search.mode) {
                            if store.canRead && rule.search.facets.isEmpty { Text("本机和 NAS").tag(3) }
                            Text("NAS").tag(1)
                        }
                        Text("在本机按账号保存查询条件，随日期和新增照片自动更新。移除登录时清除。").font(.footnote)
                    } else if !editing && canWriteNAS {
                        Picker("保存到", selection: $network) {
                            Text("本机").tag(false)
                            Text("NAS").tag(true)
                        }.disabled(lockedToNAS || localOnly)
                        if localOnly {
                            Text(lockedToNAS ? "请移除 NAS 专属条件后保存为本机智能相册。" : "组合搜索规则保存在本机，打开时重新计算。").font(.footnote)
                        }
                    }
                    if network && !accountBound {
                        Picker("图库", selection: $library) {
                            Text("默认范围").tag("")
                            ForEach(store.folders.filter { $0.depth == 0 && !$0.locked }) { link in
                                Text(link.title).tag(link.filter["libraryId"] ?? "")
                            }
                        }
                    }
                } footer: {
                    Text(network && !accountBound ? "规则将保存到当前 NAS，其他有权限的成员可见。相对日期会按今天换算成固定日期，滚动范围请用「最近」。" :
                            "每次打开时重新匹配，包括新加入的照片。场景和图片文字需要在本机完成分析。")
                }
                Section("同时满足以下条件") {
                    TextField("例如 今年 收藏", text: $rule.search.text, axis: .vertical).lineLimit(1...4)
                    ForEach(rule.search.facets, id: \.self) { facet in
                        Button("移除「\(facet.label)」") { rule.search.facets.removeAll { $0 == facet } }
                    }
                    if accountBound {
                        Text("滚动日期可直接写入条件，例如「最近三个月」。").font(.footnote)
                    } else {
                        Picker("最近", selection: $rule.recent) {
                            Text("不限").tag(0)
                            ForEach([7, 30, 90, 365], id: \.self) { Text("\($0) 天").tag($0) }
                        }
                    }
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 72))]) {
                        ForEach(["照片","视频","收藏","实况","截图","今年","上个月","昨天"], id: \.self) { token in
                            Button {
                                var tokens = rule.search.tokens
                                if tokens.contains(token) { tokens.removeAll { $0 == token } }
                                else {
                                    if ["照片","视频"].contains(token) { tokens.removeAll { ["照片","视频"].contains($0) } }
                                    tokens.append(token)
                                }
                                rule.search.text = tokens.joined(separator: " ")
                            } label: { Chip(title: token, selected: rule.search.tokens.contains(token)) }.buttonStyle(.plain)
                        }
                    }
                }
                if let issue { Text(issue).foregroundStyle(.red) }
                if busy { ProgressView() }
            }
            .navigationTitle(editing ? "修改条件" : "新建智能相册").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await save() } }.disabled(!ready)
                }
            }
            .onAppear {
                owner = store.visibleScope
                let fromServer = rule.search.mode == 1 || rule.search.mode == 3
                accountBound = canBind && (editing ? fromServer : (localOnly || !canWriteNAS) && (fromServer || lockedToNAS))
                network = canWriteNAS && !localOnly && !editing && (lockedToNAS || fromServer)
            }
            .onChange(of: accountBound) { _, enabled in
                if enabled && (lockedToNAS || rule.search.mode == 0) { rule.search.mode = lockedToNAS ? 1 : 3 }
            }
            .onChange(of: store.visibleScope) { _, _ in dismiss() }
            .onChange(of: canBind) { _, allowed in
                if !editing && !allowed { accountBound = false }
            }
            .onChange(of: localOnly) { _, local in if local { network = false } }
            .disabled(busy).interactiveDismissDisabled(busy)
        }
    }
    private func save() async {
        guard ready else { return }
        busy = true
        defer { busy = false }
        rule.title = title
        do {
            if accountBound {
                guard let owner, owner == store.visibleScope else { throw GalleryError.expired }
                if lockedToNAS || rule.search.mode == 0 { rule.search.mode = lockedToNAS ? 1 : 3 }
                try RuleBook.set(rule, scope: owner)
                dismiss()
                return
            }
            rule.search.mode = network ? 1 : 0
            if network {
                struct Body: Encodable { let name: String, filter: [String: RuleValue] }
                guard let api = store.api else { throw GalleryError.login }
                var filter = rule.networkFilter
                if let id = Int(library) { filter["libraryId"] = .integer(id) }
                guard !filter.isEmpty else { throw GalleryError.invalid }
                _ = try await api.mutate("smart-albums", Body(name: title, filter: filter))
            } else { try RuleBook.set(rule) }
            dismiss()
        } catch GalleryError.access { issue = "请检查写入权限，并选择一座可访问的图库。" }
        catch { issue = error.localizedDescription }
    }
}
