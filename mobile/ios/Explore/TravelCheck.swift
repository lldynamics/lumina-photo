import SwiftUI

struct TravelCheck: View {
    @Environment(GalleryStore.self) private var store
    @State private var departure = Calendar.current.startOfDay(for: Date())
    @State private var returning = Calendar.current.date(byAdding: .day, value: 7, to: Date()) ?? Date()
    @State private var selected = Set<String>()
    @State private var packs = [TravelPack]()
    @State private var saved = [SavedAlbum]()
    @State private var progress: String?
    @State private var issue: String?
    @State private var free: Int64?
    @State private var choosing = false
    @State private var confirmation: [TravelPack]?
    @State private var retry = 0
    @State private var scope: UUID?
    @State private var inspection = UUID()
    @State private var checked: String?
    private var center: DownloadCenter { store.downloads }

    private var catalog: [AlbumLink] {
        if store.offline {
            return saved.map { AlbumLink(id: $0.source, title: $0.title, count: $0.entries.count, symbol: "arrow.down.circle") }
        }
        return (store.albums + store.folders).filter { !$0.locked && !$0.unlocked }
    }
    private var links: [AlbumLink] { catalog.filter { selected.contains($0.id) } }
    private var pending: [DownloadJob] {
        guard scope == store.visibleScope, store.api?.unlockCookie == nil else { return [] }
        let visible = Set(links.map(\.id))
        return center.jobs.filter { $0.phase != .finished && visible.contains($0.source ?? "") }
    }
    private var repairs: [TravelPack] {
        guard checked == signature, scope == store.visibleScope else { return [] }
        return packs.filter { $0.canRepair && !center.hasAlbum($0.link.id) }
    }
    private var space: TravelPack.Space { TravelPack.space(packs, free: free) }
    private var size: Int64 { packs.reduce(0) { TravelPack.sum($0, $1.required) } }
    private var signature: String {
        "\(store.api?.unlockEpoch.uuidString ?? "")-\(store.offlineGeneration)-\(store.offline)-\(retry)-" +
        links.map { "\($0.id):\($0.count)" }.sorted().joined(separator: "|")
    }

    var body: some View {
        List {
            if store.api?.unlockCookie != nil {
                Text("请先锁定隐私文件夹，再检查或更新离线旅行包。")
            } else if let api = store.api {
                if !packs.isEmpty, checked == signature { overview }
                dates(api.session)
                Section {
                    Button {
                        choosing = true
                    } label: {
                        LabeledContent("选择相册", value: links.isEmpty ? "尚未选择" : "已选 \(links.count) 本")
                    }.disabled(catalog.isEmpty).accessibilityIdentifier("pack.choose")
                    if catalog.isEmpty {
                        Text(store.offline ? "本机暂无可检查的离线相册。" : "还没有可下载的 NAS 相册或文件夹。")
                            .foregroundStyle(.secondary)
                    }
                    if selected.count > links.count {
                        Label("有 \(selected.count - links.count) 本相册当前不可用，未计入检查。请联网或重新选择。", systemImage: "exclamationmark.triangle")
                            .font(.footnote)
                    }
                    if let progress { ProgressView(progress) }
                    if let issue { Text(issue).foregroundStyle(.secondary) }
                    if !links.isEmpty && progress == nil {
                        Button("重新检查", systemImage: "arrow.clockwise") { retry += 1 }
                    }
                } footer: {
                    Text(store.offline ? "离线中。仅按上次下载的清单检查，联网后请核对 NAS 变化。" :
                            "选择后自动核对照片、视频和实况两部分的内容指纹。只检查本应用内的离线副本。")
                }
                if !packs.isEmpty, checked == signature {
                    capacity
                    ForEach(packs, id: \.link.id) { pack in
                        packSummary(pack)
                    }
                }
                if !pending.isEmpty {
                    Section("补齐进度") {
                        if let blocked = center.blocked { Text(blocked).foregroundStyle(.secondary) }
                        ForEach(pending) { job in DownloadRow(job: job, center: center) }
                    }
                }
                if let problem = center.issue { Text(problem).foregroundStyle(.secondary) }
            } else { ConnectPrompt() }
        }
        .navigationTitle("离线旅行包")
        .task(id: store.visibleScope) {
            guard scope != store.visibleScope else { return }
            selected = []
            saved = []
            scope = nil
            guard let account = store.visibleScope else { return }
            let prefs = UserDefaults.standard
            let key = "travelPack." + account.uuidString
            if let date = prefs.object(forKey: key + ".end") as? Date,
               Calendar.current.startOfDay(for: date) >= Calendar.current.startOfDay(for: Date()) {
                departure = max(departure, prefs.object(forKey: key + ".start") as? Date ?? departure)
                returning = max(departure, date)
                selected = Set(prefs.stringArray(forKey: key) ?? [])
            }
            scope = account
        }
        .task(id: "\(store.visibleScope?.uuidString ?? "")-\(store.offlineGeneration)") {
            guard let account = store.visibleScope else { return }
            do {
                let entries = try await OfflineFiles.shared.list(account)
                guard !Task.isCancelled, account == store.visibleScope else { return }
                saved = entries
            } catch { if !Task.isCancelled { issue = error.localizedDescription } }
        }
        .onChange(of: selected) { remember() }
        .onChange(of: returning) { remember() }
        .onChange(of: departure) { if returning < departure { returning = departure }; remember() }
        .task(id: signature) { await inspect() }
        .sheet(isPresented: $choosing) { TravelPicker(catalog: catalog, choice: selected) { selected = $0 } }
        .safeAreaInset(edge: .bottom) {
            if !repairs.isEmpty && progress == nil {
                Button {
                    let approved = repairs
                    if space == .unknown || approved.contains(where: { $0.retired > 0 }) { confirmation = approved }
                    else { repair(approved) }
                } label: {
                    Label("一键补齐 \(repairs.reduce(0) { $0 + $1.gaps.count }) 项", systemImage: "arrow.down.circle.fill")
                        .frame(maxWidth: .infinity)
                }.galleryPrimaryAction().controlSize(.large).disabled(space == .short)
                    .padding().background(.bar).accessibilityIdentifier("pack.repair")
            }
        }
        .confirmationDialog("确认更新离线副本？", isPresented: Binding(get: { confirmation != nil },
            set: { if !$0 { confirmation = nil } }), titleVisibility: .visible, presenting: confirmation) { approved in
            Button("继续补齐") { repair(approved) }
        } message: { approved in
            let removed = approved.reduce(0) { $0 + $1.retired }
            Text((space == .unknown ? "暂时不能确认剩余空间充足。" : "") +
                 (removed > 0 ? "有 \(removed) 项已不在最新清单。更新完成后它们会从这份离线副本移除，NAS 原件不变。" : ""))
        }
    }

    private var overview: some View {
        let total = packs.reduce(0) { $0 + $1.count }
        let verified = packs.reduce(0) { $0 + $1.verified }
        let previews = packs.reduce(0) { $0 + $1.previews }
        let complete = selected.count == packs.count && packs.allSatisfy(\.ready)
        return Section {
            VStack(alignment: .leading, spacing: 8) {
                Label(complete ? "所选相册原件齐全" : "原件还需检查",
                      systemImage: complete ? "checkmark.seal.fill" : "suitcase.rolling")
                    .font(.headline).foregroundStyle(.tint)
                if total > 0 {
                    ProgressView(value: Double(verified), total: Double(total))
                        .accessibilityLabel("原件验证进度")
                    Text("\(verified) / \(total) 项通过校验").font(.subheadline.weight(.medium)).monospacedDigit()
                }
                if verified < total {
                    Text("待处理 \(total - verified) 项 · 仅有缩略图 \(previews) 项")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                if store.offline { Text("仅按上次下载的清单核对").font(.footnote).foregroundStyle(.secondary) }
            }.padding(.vertical, 5)
        }
    }

    private func dates(_ session: GallerySession) -> some View {
        Section("行程") {
            DatePicker("出发", selection: $departure, in: Calendar.current.startOfDay(for: Date())..., displayedComponents: .date)
            DatePicker("返回", selection: $returning, in: departure..., displayedComponents: .date)
            if TravelPack.covers(returning, expires: session.expires) {
                Label("登录覆盖返程当天", systemImage: "checkmark.circle").foregroundStyle(.tint)
                Text("有效至 " + session.expires.formatted(date: .abbreviated, time: .shortened)).font(.footnote)
                    .foregroundStyle(.secondary)
            } else {
                Label("登录未覆盖返程当天", systemImage: "exclamationmark.triangle")
                ExpiryNotice(session: session)
            }
        }
    }

    private var capacity: some View {
        Section {
            LabeledContent("可用空间", value: free.map(formatByteSize) ?? "无法读取")
            LabeledContent("补齐预计需预留", value: formatByteSize(size))
            if space == .short { Label("空间不足，请先释放设备空间", systemImage: "exclamationmark.triangle") }
            else if space == .unknown { Label("容量信息不完整，暂不能判断", systemImage: "questionmark.circle") }
            else if !store.offline { Label("预计空间足够", systemImage: "checkmark.circle").foregroundStyle(.tint) }
        } header: { Text("设备空间") } footer: {
            Text("按可补齐的相册估算，含实况视频和临时开销。复用已验证的原件，实际空间以下载结果为准。")
        }
    }

    private func packSummary(_ pack: TravelPack) -> some View {
        Section {
            let gaps = pack.gaps
            let ready = pack.verified
            Label("\(ready) / \(pack.count) 项通过校验", systemImage: pack.ready ? "checkmark.seal" : "doc.text.magnifyingglass")
            Text("\(pack.count - pack.videos) 张照片（含 \(pack.livePhotos) 张实况） · \(pack.videos) 个视频")
                .font(.footnote).foregroundStyle(.secondary)
            if pack.count == 0 { Text("相册中没有可检查的项目。") }
            if !gaps.isEmpty {
                LabeledContent("仅有缩略图", value: "\(pack.previews) 项")
                NavigationLink("查看待处理 \(gaps.count) 项") {
                    List(gaps) { item in
                        LabeledContent(item.name, value: item.state.rawValue)
                    }.navigationTitle(pack.link.title)
                }
            }
            if pack.retired > 0 {
                NavigationLink("查看更新后将移除的 \(pack.retired) 项旧副本") {
                    List(Array(pack.retiredNames.enumerated()), id: \.offset) { _, name in Text(name) }
                        .navigationTitle("将从本机离线相册移除")
                }
            }
            if pack.blocked { Text("存在无法核对的原件，请检查 NAS 文件与访问权限后重试。").font(.footnote) }
        } header: { Text(pack.link.title) }
    }

    private func remember() {
        guard let scope, scope == store.visibleScope, store.api?.unlockCookie == nil else { return }
        let key = "travelPack." + scope.uuidString
        let prefs = UserDefaults.standard
        let privateIDs = Set(store.folders.filter { $0.locked || $0.unlocked }.map(\.id))
        prefs.set(Array(selected.subtracting(privateIDs)), forKey: key)
        prefs.set(departure, forKey: key + ".start")
        prefs.set(returning, forKey: key + ".end")
    }

    private func inspect() async {
        let current = UUID(), input = signature
        inspection = current
        checked = nil
        confirmation = nil
        packs = []
        issue = nil
        progress = nil
        guard let api = store.api, api.unlockCookie == nil, !api.session.isLocked,
              scope == api.session.scope, !links.isEmpty else { return }
        progress = "正在检查原件…"
        defer { if !Task.isCancelled { progress = nil } }
        do {
            var result = [TravelPack]()
            for link in links {
                let pack = try await OfflineFiles.shared.travel(link, api: api, cache: store.cache, offline: store.offline) { done, total in
                    Task { @MainActor in
                        if current == inspection && progress != nil && api.matchesAccess(store.api) { progress = "\(link.title) · \(done)/\(total)" }
                    }
                }
                try Task.checkCancellation()
                guard api.matchesAccess(store.api) else { return }
                result.append(pack)
            }
            guard api.matchesAccess(store.api), current == inspection, input == signature else { return }
            free = availableSpace()
            packs = result
            checked = input
        } catch {
            guard !Task.isCancelled, api.matchesAccess(store.api) else { return }
            issue = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }

    private func availableSpace() -> Int64? {
        let values = try? URL.applicationSupportDirectory.resourceValues(
            forKeys: [.volumeAvailableCapacityForImportantUsageKey, .volumeAvailableCapacityKey]
        )
        return values?.volumeAvailableCapacityForImportantUsage
            ?? values?.volumeAvailableCapacity.map(Int64.init)
    }

    private func repair(_ approved: [TravelPack]) {
        guard !store.offline, store.api?.unlockCookie == nil, scope == store.visibleScope, checked == signature, !approved.isEmpty,
              approved.map(\.approval) == repairs.map(\.approval) else {
            issue = TravelFailure.changed.localizedDescription
            return
        }
        let previous = space
        free = availableSpace()
        guard space != .short else { issue = "可用空间已变化，请先释放设备空间。"; return }
        if space == .unknown && previous != .unknown { confirmation = approved; return }
        do { for pack in approved { try center.add(pack) } }
        catch { issue = error.localizedDescription }
    }
}

private struct TravelPicker: View {
    @Environment(\.dismiss) private var dismiss
    let catalog: [AlbumLink]
    @State var choice: Set<String>
    let apply: (Set<String>) -> Void
    @State private var search = ""

    var body: some View {
        NavigationStack {
            List(catalog.filter { search.isEmpty || $0.title.localizedCaseInsensitiveContains(search) }) { album in
                Button {
                    if choice.contains(album.id) { choice.remove(album.id) }
                    else { choice.insert(album.id) }
                } label: {
                    HStack {
                        Label(album.title, systemImage: album.symbol)
                        Spacer()
                        Text("\(album.count)").foregroundStyle(.secondary)
                        Image(systemName: choice.contains(album.id) ? "checkmark.circle.fill" : "circle")
                    }
                }.accessibilityValue(choice.contains(album.id) ? "已选" : "未选").accessibilityIdentifier("pack.album." + album.id)
            }.searchable(text: $search, prompt: "搜索 NAS 相册和文件夹")
                .navigationTitle("选择旅行相册").navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                    ToolbarItem(placement: .confirmationAction) { Button("完成") { apply(choice); dismiss() } }
                }
        }
    }
}
