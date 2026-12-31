import SwiftUI

@MainActor @Observable
final class PhotoSync {
    struct Conflict: Identifiable {
        let local: ReplicaEntry, server: ReplicaEntry
        let title: String
        var id: String { local.key }

        static func summary(for entry: ReplicaEntry) -> String {
            switch entry.kind {
            case "wall":
                if let wall: ReplicaState.Wall = try? entry.value() {
                    return wall.source == "nas" ? "来源：仅 NAS" : "来源：全部照片"
                }
            case "progress":
                if let progress: ReplicaState.Progress = try? entry.value() {
                    let total = max(0, Int(progress.seconds.rounded()))
                    let mins = total / 60
                    let secs = total % 60
                    return String(format: "播放至 %02d:%02d", mins, secs)
                }
            case "adjust":
                if let edit: Adjustments = try? entry.value() {
                    var parts = [String]()
                    if edit.filterPreset != .original { parts.append("滤镜 \(edit.filterPreset.displayTitle)") }
                    if edit.turn != 0 { parts.append("旋转 \(edit.turn * 90)°") }
                    if edit.crop < 0.999 || edit.cropRatio != .original { parts.append("裁剪 \(edit.cropRatio.displayTitle)") }
                    if abs(edit.exposure) > 0.01 { parts.append(String(format: "曝光 %+.1f", edit.exposure)) }
                    if abs(edit.brightness) > 0.01 { parts.append(String(format: "亮度 %+.1f", edit.brightness)) }
                    if abs(edit.contrast - 1) > 0.01 { parts.append(String(format: "对比 %.2f", edit.contrast)) }
                    if abs(edit.saturation - 1) > 0.01 { parts.append(String(format: "饱和 %.2f", edit.saturation)) }
                    if abs(edit.warmth) > 0.01 { parts.append(String(format: "色温 %+.1f", edit.warmth)) }
                    return parts.isEmpty ? "默认参数（未调整）" : parts.prefix(3).joined(separator: " · ")
                }
            case "review":
                if let review: ReplicaState.Review = try? entry.value() {
                    var parts = [String]()
                    if review.pending { parts.append("待复核") }
                    if !review.kept.isEmpty { parts.append("保留 \(review.kept.count) 组") }
                    if !review.ignored.isEmpty { parts.append("忽略 \(review.ignored.count) 组") }
                    return parts.isEmpty ? "未标记" : parts.joined(separator: " · ")
                }
            case "layout":
                if let layout: ReplicaState.Layout = try? entry.value() {
                    let hiddenCount = layout.hidden.split(separator: "|").count
                    return "置顶 \(layout.pins.count) 项 · 隐藏 \(hiddenCount) 组"
                }
            default:
                break
            }
            return "修订 #\(entry.revision)"
        }
    }
    private struct Resolution { let conflict: Conflict; let useLocal: Bool }
    private var resolutions = [String: Resolution]()
    private(set) var conflicts = [Conflict]()
    private(set) var current: UUID?
    private(set) var enabled = false
    private(set) var running = false
    private(set) var last: Date?
    private(set) var message: String?
    private(set) var resume: GalleryItem?
    private(set) var favoriteIDs: Set<Int>?
    private var favoriteRevision = 0
    private(set) var received = 0
    private(set) var sent = 0
    private(set) var trigger = 0
    private(set) var layoutRevision = 0
    private var token = UUID()
    private let prefs = UserDefaults.standard
    private var tracking: String { "sync.edited." + (current?.uuidString ?? "") }
    private var pending: String { "sync.wall." + (current?.uuidString ?? "") }

    func attach(_ scope: UUID?) {
        token = UUID()
        current = scope
        running = false
        enabled = scope.map { prefs.bool(forKey: "sync.enabled." + $0.uuidString) } ?? false
        last = scope.flatMap { prefs.object(forKey: "sync.last." + $0.uuidString) as? Date }
        received = 0
        sent = 0
        conflicts = []
        resolutions = [:]
        resume = nil
        favoriteIDs = nil
        message = nil
    }

    func setEnabled(_ value: Bool) {
        guard let current else { return }
        prefs.set(value, forKey: "sync.enabled." + current.uuidString)
        attach(current)
        trigger += 1
    }

    func changedFavorites(_ marks: [Int: Bool], scope: UUID) {
        guard enabled, current == scope else { return }
        favoriteRevision += 1
        if var existing = favoriteIDs {
            for (id,value) in marks {
                if value { existing.insert(id) } else { existing.remove(id) }
            }
            favoriteIDs = existing
        }
        trigger += 1
    }

    func layoutChanged() { if enabled { trigger += 1 } }

    func recordAdjustmentBase(_ entry: ReplicaEntry, scope: UUID) async throws -> Bool {
        guard enabled, !running, current == scope else { return false }
        let cycle = token
        running = true
        defer { if cycle == token { running = false } }
        let saved = try await ReplicaDisk.shared.recordAdjustmentBase(entry, scope: scope)
        return saved && cycle == token && enabled && current == scope
    }

    func track(_ items: [GalleryItem], position: PhotoSource? = nil, access: GalleryAPI?) {
        guard enabled, let access, access.session.scope == current, access.unlockCookie == nil,
              !access.session.isLocked else { return }
        let ids = items.compactMap { $0.remote?.id }
        guard !ids.isEmpty else {
            if position == nil && !items.isEmpty { trigger += 1 }
            return
        }
        if let position, let id = ids.first {
            prefs.set([position == .nas ? "nas" : "all", String(id)], forKey: pending)
        } else {
            let existing = Set(prefs.array(forKey: tracking) as? [Int] ?? [])
            prefs.set(Array(existing.union(ids)), forKey: tracking)
        }
        trigger += 1
    }

    func resolve(_ conflict: Conflict, useLocal: Bool) {
        resolutions[conflict.id] = Resolution(conflict: conflict, useLocal: useLocal)
        trigger += 1
    }

    func resolveAll(useLocal: Bool) {
        guard !conflicts.isEmpty else { return }
        for conflict in conflicts {
            resolutions[conflict.id] = Resolution(conflict: conflict, useLocal: useLocal)
        }
        trigger += 1
    }

    private func syncLayout(_ value: ReplicaState.Layout, key: String, keys: [String: String]) -> [String] {
        if prefs.string(forKey: "albums.sections") != value.order { prefs.set(value.order, forKey: "albums.sections") }
        if prefs.string(forKey: "albums.hidden") != value.hidden { prefs.set(value.hidden, forKey: "albums.hidden") }
        var seen = Set<String>()
        let pins = value.pins.compactMap { keys[$0] }.filter { seen.insert($0).inserted }
        let resolved = pins.joined(separator: "\n")
        if prefs.string(forKey: key) != resolved {
            prefs.set(resolved, forKey: key)
            layoutRevision += 1
        }
        return pins.map(ReplicaState.digest)
    }

    private func reconcile(store: GalleryStore, pulled: ReplicaState.Pull, plan: ReplicaPlan,
                           photos: [Int: RemotePhoto], state: inout ReplicaState) throws -> [ReplicaEntry] {
        guard let scope = current else { throw GalleryError.expired }
        let matches = plan.matches
        var sends = [ReplicaEntry]()
        var next = [Conflict]()
        var reviews = store.review.choices
        var changedReview = false, changedColors = false
        var pendingWallWrite = false
        func merge(_ local: ReplicaEntry, empty: Bool, title: String, apply: (ReplicaEntry) throws -> Void) throws {
            let remote = pulled.changes[local.key]
            var choice = state.decision(local, empty: empty, remote: remote)
            if let selected = resolutions[local.key], selected.conflict.server == remote, local.same(selected.conflict.local) {
                choice = selected.useLocal ? .send : .receive
            }
            switch choice {
            case .send:
                guard !pulled.readonly else {
                    if local.kind == "wall" { pendingWallWrite = true }
                    return
                }
                var entry = local
                entry.revision = remote?.revision ?? 0
                sends.append(entry)
            case .receive:
                guard let remote else { return }
                try apply(remote)
                received += 1
                state.known[local.key] = remote
            case .unchanged: state.known[local.key] = remote
            case .conflict:
                if let remote { next.append(Conflict(local: local, server: remote, title: title)) }
            case .ignore: state.known[local.key] = nil
            }
        }

        if store.foldersLoaded {
            let pinKey = "gallery.pins." + scope.uuidString
            let links = visibleLinks(store)
            var keys = [String: String]()
            for id in links { keys[ReplicaState.digest(id)] = id }
            let pins = projectedPins(key: pinKey, links: links)
            let fullPins = try state.fullPins(pins, available: Set(keys.keys))
            let layout = ReplicaState.Layout(order: prefs.string(forKey: "albums.sections") ?? "",
                                             hidden: prefs.string(forKey: "albums.hidden") ?? "", pins: fullPins)
            let entry = try ReplicaEntry.entry("layout", nil, layout)
            var receivedLayout: ReplicaState.Layout?
            try merge(entry, empty: layout == .init(), title: "相册排序") { remote in
                receivedLayout = try remote.value()
            }
            if receivedLayout != nil || entry.same(state.known[entry.key]) {
                state.projectedPins = syncLayout(receivedLayout ?? layout, key: pinKey, keys: keys)
            }
        }
        let wall = prefs.stringArray(forKey: pending) ?? []
        let location = pulled.changes["wall"]
        if wall.count == 2, let id = Int(wall[1]), let photo = photos[id] {
            let value = ReplicaState.Wall(source: wall[0])
            let local = try ReplicaEntry.entry("wall", photo, value)
            try merge(local, empty: false, title: "浏览位置") { _ in }
            if !pendingWallWrite && state.known["wall"]?.same(location) == true && !next.contains(where: { $0.id == "wall" }) &&
                !sends.contains(where: { $0.key == "wall" }) { prefs.removeObject(forKey: pending) }
        } else if let location {
            if state.known["wall"]?.revision != location.revision { received += 1 }
            state.known["wall"] = location
        }
        if let location, let photo = photos[location.item] {
            let value: ReplicaState.Wall = try location.value()
            let row = GalleryItem(local: matches.locals[photo.id], remote: photo)
            resume = row
            if prefs.object(forKey: pending) == nil {
                let key = WallBookmark.key(scope: scope, source: value.source == "nas" ? .nas : .all, filter: .all)
                WallBookmark.save(row, key: key)
            }
        } else { resume = nil }

        for photo in plan.rows {
            let matched = matches.locals[photo.id]
            let item = GalleryItem(local: matched, remote: photo)
            let remoteOnly = GalleryItem(local: nil, remote: photo)
            if item.video {
                let legacy = ReplicaState.progressKey(item, scope: scope)
                let key = matched.map(ReplicaState.localProgressKey) ?? legacy
                let other = ReplicaState.progressKey(remoteOnly, scope: scope)
                let primary = prefs.object(forKey: key) as? Double ?? prefs.object(forKey: legacy) as? Double
                let secondary = prefs.object(forKey: other) as? Double
                let last: ReplicaState.Progress? = try state.known["progress.\(photo.id)"]?.value()
                let seconds = (primary == last?.seconds ? secondary : nil) ?? primary ?? secondary ?? 0
                let progress = ReplicaState.Progress(seconds: seconds)
                let local = try ReplicaEntry.entry("progress", photo, progress)
                try merge(local, empty: primary == nil && secondary == nil, title: "视频进度 · " + photo.filename) { remote in
                    let progress: ReplicaState.Progress = try remote.value()
                    prefs.set(progress.seconds, forKey: key)
                    if key != other { prefs.set(progress.seconds, forKey: other) }
                }
                if key != other && (state.known[local.key]?.same(local) == true || sends.last?.same(local) == true) {
                    if primary != seconds { prefs.set(seconds, forKey: key) }
                    if secondary != seconds { prefs.set(seconds, forKey: other) }
                }
            } else {
                let key = Adjustments.key(item, scope)
                let other = Adjustments.key(remoteOnly, scope)
                let primary = Adjustments.stored(key, defaults: prefs)
                let secondary = key == other ? primary : Adjustments.stored(other, defaults: prefs)
                let edit = try state.chooseEdit(item: photo.id, key: key, primary: primary, secondary: secondary)
                let local = try ReplicaEntry.entry("adjust", photo, edit)
                try merge(local, empty: primary == nil && secondary == nil, title: "调整参数 · " + photo.filename) { remote in
                    let setting: Adjustments = try remote.value()
                    try setting.store(key, origin: .synced)
                    if other != key { try setting.store(other, origin: .synced) }
                    changedColors = true
                }
                if key != other && (state.known[local.key]?.same(local) == true || sends.last?.same(local) == true) {
                    if primary != edit { try edit.store(key, origin: .synced); changedColors = true }
                    if secondary != edit { try edit.store(other, origin: .synced); changedColors = true }
                }
                if !next.contains(where: { $0.id == local.key }) {
                    state.mirrors[local.key] = key != other ? key : nil
                }
            }

            if let local = matched, store.insights.restored, local.modified != nil {
                let review = matches.review(local, store.review.choices)
                let entry = try ReplicaEntry.entry("review", photo, review)
                if let remote = pulled.changes[entry.key] {
                    let value: ReplicaState.Review = try remote.value()
                    let signatures = Set((matches.groups[local.id] ?? []).map(\.signature))
                    guard Set(value.kept + value.ignored).isSubset(of: signatures) else { continue }
                }
                try merge(entry, empty: review == .init(), title: "整理记录 · " + photo.filename) { remote in
                    matches.apply(try remote.value(), to: local, choices: &reviews)
                    changedReview = true
                }
            }
        }
        if changedReview { store.review.edit { $0 = reviews } }
        if changedColors { store.editGeneration += 1 }
        resolutions = [:]
        conflicts = next
        return sends
    }

    private func visibleLinks(_ store: GalleryStore) -> [String] {
        ["favorites"] + (store.albums + store.folders).filter { !$0.locked && !$0.unlocked }.map(\.id)
    }

    private func projectedPins(key: String, links: [String]) -> [String] {
        let visible = Set(links)
        return (prefs.string(forKey: key) ?? "").split(separator: "\n").map(String.init)
            .filter(visible.contains).map(ReplicaState.digest)
    }

    func synchronize(_ store: GalleryStore) async {
        guard !running, enabled, let api = store.api, let scope = current, scope == api.session.scope else { return }
        guard api.unlockCookie == nil, !api.session.isLocked else {
            message = String(localized: "锁定隐私文件夹并确认账号有效后会继续同步。")
            return
        }
        guard !store.offline else { message = "等待 NAS 恢复连接。"; return }
        running = true
        let cycle = UUID()
        token = cycle
        defer { if token == cycle { running = false } }
        message = nil
        sent = 0
        received = 0
        func verify(acknowledging: Bool = false) throws {
            guard acknowledging || !Task.isCancelled, current == scope, token == cycle, enabled, store.visibleScope == scope,
                  api.matchesAccess(store.api), !api.session.isLocked else { throw CancellationError() }
        }
        do {
            let original = try await ReplicaDisk.shared.read(scope)
            try verify()
            var state = original
            let pulled = try await api.pullReplica()
            try verify()
            var photos = pulled.photos
            for photo in store.remote where photos[photo.id] == nil { photos[photo.id] = photo }
            let changed = Set(prefs.array(forKey: tracking) as? [Int] ?? [])
            let position = prefs.stringArray(forKey: pending)
            let initialTrigger = trigger
            func makePlan(_ candidates: [Int: RemotePhoto], verified: Set<Int>? = nil) async -> ReplicaPlan {
                await Task.detached(priority: .utility) {
                    [local = store.local, index = store.insights.records, sets = store.insights.groups,
                     choices = store.review.choices, known = original.known] in
                    let names = UserDefaults.standard.dictionaryRepresentation().keys
                    let keys = Set(names.compactMap { $0.hasPrefix("movie.") ? $0 : EditHistory.indexedKey($0) })
                    return ReplicaPlan(scope: scope, local: local, photos: candidates, records: index, sets: sets,
                                       choices: choices, known: known, pulled: pulled, changed: changed, keys: keys,
                                       verified: verified)
                }.value
            }
            // The wall is only a source of candidate IDs. Read dirty rows from
            // the NAS before resolving preference keys or generating mutations.
            var plan = await makePlan(photos)
            try verify()
            var missing = changed.union(plan.rows.map(\.id))
            if let position, position.count == 2, let id = Int(position[1]) { missing.insert(id) }
            missing.subtract(pulled.photos.keys)
            if !missing.isEmpty {
                for id in missing { photos[id] = nil }
                var page = GalleryPage(ids: Array(missing), filter: [:])
                var verified = Set(pulled.photos.keys)
                while page.remaining > 0 {
                    for photo in try await api.items(page) where photo.isMissing != true && photo.deletedAt == nil {
                        verified.insert(photo.id)
                        photos[photo.id] = photo
                    }
                    try verify()
                    page.cursor += page.next.count
                }
                plan = await makePlan(photos, verified: verified)
                try verify()
            }
            let revision = favoriteRevision
            let favorites = Set(try await api.selection(["favorite":"1"]).ids)
            try verify()
            let prepared = try reconcile(store: store, pulled: pulled, plan: plan, photos: photos, state: &state)
            var progress = plan.tracking
            progress.completed.subtract(conflicts.map(\.local.item))
            let sends = prepared.filter { entry in
                guard entry.fitsPayloadLimit else { progress.skip(entry); return false }
                return true
            }
            let projected = projectedPins(key: "gallery.pins." + scope.uuidString, links: visibleLinks(store))
            if revision == favoriteRevision {
                if let old = favoriteIDs, old != favorites { store.remoteFavoritesChanged() }
                favoriteIDs = favorites
            }
            if revision == favoriteRevision, store.remote.contains(where: { $0.isFavorite != favorites.contains($0.id) }) {
                store.remote = store.remote.map { p in var updated = p; updated.isFavorite = favorites.contains(p.id); return updated }
                store.revision += 1
                if store.canSaveRemote { await store.cache?.snapshot(store.remote, first: store.newerCount) }
                try verify()
            }
            if state != original {
                try await ReplicaDisk.shared.persist(state, scope: scope)
                try verify()
            }
            var retry = false
            for offset in stride(from: 0, to: sends.count, by: 50) {
                var queue = [Array(sends.dropFirst(offset).prefix(50))]
                var refreshed = false
                while let batch = queue.popLast() {
                    try verify()
                    let result: [ReplicaState.Acknowledgment]
                    do { result = try await api.pushReplica(batch) }
                    catch where error.luminaStatusCode == 409 {
                        try verify()
                        if !refreshed {
                            refreshed = true
                            let ids = Set(batch.map(\.item).filter { $0 > 0 })
                            let rows = try await api.items(GalleryPage(ids: Array(ids), filter: [:]))
                            try verify()
                            let latest = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
                            let valid = batch.filter { entry in
                                guard entry.stillApplies(to: latest[entry.item]) else { progress.skip(entry); return false }
                                return true
                            }
                            if !valid.isEmpty { queue.append(valid) }
                        } else if batch.count > 1 {
                            let mid = batch.count / 2
                            queue.append(Array(batch.dropFirst(mid)))
                            queue.append(Array(batch.prefix(mid)))
                        } else if let entry = batch.first { progress.skip(entry) }
                        continue
                    }
                    try verify(acknowledging: true)
                    let before = sent
                    var clearWall = false
                    for (entry, response) in zip(batch, result) {
                        if response.conflict { retry = true; continue }
                        var accepted = entry
                        accepted.revision = response.revision
                        state.known[entry.key] = accepted
                        sent += 1
                        if entry.kind == "layout" { state.projectedPins = projected }
                        if entry.kind == "wall" { clearWall = true }
                    }
                    if sent > before {
                        try await ReplicaDisk.shared.persist(state, scope: scope, acknowledged: true)
                        try verify()
                        if clearWall, position == prefs.stringArray(forKey: pending) {
                            prefs.removeObject(forKey: pending)
                            resume = nil
                        }
                    }
                }
            }
            let skipped = progress.skipped
            if !retry && initialTrigger == trigger && !progress.completed.isEmpty {
                let dirty = Set(prefs.array(forKey: tracking) as? [Int] ?? [])
                prefs.set(Array(dirty.subtracting(progress.completed)), forKey: tracking)
            }
            if retry { message = "其他设备刚刚更新了记录，即将重新核对。"; trigger += 1 }
            else if skipped > 0 { message = String(localized: "有 \(skipped) 条记录超出大小限制、原件变更或不可用，已跳过。其余记录已核对。") }
            else if !conflicts.isEmpty { message = "有 \(conflicts.count) 处不同的修改待选择。" }
            else if pulled.readonly && (!changed.isEmpty || prefs.object(forKey: pending) != nil) {
                message = "当前账号只读，已接收 NAS 记录。"
            } else if initialTrigger == trigger {
                last = Date()
                prefs.set(last, forKey: "sync.last." + scope.uuidString)
                if pulled.readonly { message = "当前账号只读，已接收 NAS 记录。" }
            }
        } catch is CancellationError { return }
        catch {
            guard token == cycle, api.matchesAccess(store.api) else { return }
            if error.luminaStatusCode == 404 { message = String(localized: "此 NAS 尚未安装跨设备同步接口。") }
            else if error.luminaStatusCode == 409 { message = String(localized: "部分照片已变化，请刷新图库后重试。") }
            else { message = error.localizedDescription }
            await store.handle(error, scope: scope)
        }
    }
}

struct SyncLifecycle: ViewModifier {
    @Environment(\.scenePhase) private var phase
    @AppStorage("albums.sections") private var order = ""
    @AppStorage("albums.hidden") private var hidden = ""
    let store: GalleryStore
    private var sync: PhotoSync { store.sync }
    private var lifecycle: String {
        "\(store.visibleScope?.uuidString ?? "")-\(sync.enabled)-\(phase == .active)-\(store.localReady)"
    }
    func body(content: Content) -> some View {
        content
            .task(id: "\(lifecycle)-\(store.offline)-\(update)") {
                guard phase == .active, !store.offline else { return }
                await store.favorites.flush(store)
            }
            .task(id: lifecycle) {
                guard phase == .active, sync.enabled, store.localReady else { return }
                while !Task.isCancelled {
                    if !store.loadingRemote { await sync.synchronize(store) }
                    do { try await Task.sleep(for: .seconds(90)) } catch { return }
                }
            }
            .task(id: "\(lifecycle)-\(sync.trigger)-\(store.review.revision)-\(order)-\(hidden)-\(update)") {
                guard phase == .active, sync.enabled, store.localReady else { return }
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
                if !store.loadingRemote { await sync.synchronize(store) }
            }
    }
    private var update: Double { store.visibleScope.flatMap { store.lastLibraryUpdate[$0]?.timeIntervalSince1970 } ?? 0 }
}

struct SyncSettings: View {
    @Environment(GalleryStore.self) private var store
    @State private var confirm = false
    @State private var selection: ViewerSelection?
    private var sync: PhotoSync { store.sync }
    var body: some View {
        List {
            if let api = store.api {
                Section {
                    LabeledContent(api.session.displayName, value: api.session.origin.host ?? "NAS")
                    Toggle("自动同步", isOn: Binding(get: { sync.enabled }, set: { value in
                        if value { confirm = true } else { sync.setEnabled(false) }
                    }))
                    if let last = sync.last { LabeledContent("上次完成", value: last.formatted(date: .abbreviated, time: .standard)) }
                    if sync.enabled {
                        if sync.running { ProgressView("核对更改…") }
                        else {
                            LabeledContent("本次同步", value: "上传 \(sync.sent) 项 · 接收 \(sync.received) 项")
                            Button("立即同步", systemImage: "arrow.triangle.2.circlepath") {
                                Task {
                                    if store.offline { await store.refreshRemote() }
                                    await sync.synchronize(store)
                                }
                            }
                        }
                        if let message = sync.message { Text(message).foregroundStyle(.secondary) }
                    }
                } footer: {
                    Text("仅与当前 NAS 的同一账号同步。开启后在前台自动更新，关闭后保留已有记录。")
                }
                if sync.enabled, let item = sync.resume {
                    Section("继续浏览") {
                        Button {
                            selection = ViewerSelection(id: item.id, items: [item], index: 0)
                        } label: {
                            HStack {
                                GalleryImage(item: item).frame(width: 66, height: 66).clipShape(.rect(cornerRadius: 10))
                                Text(item.date.wallLabel(.day))
                                Spacer()
                                Image(systemName: "arrow.up.right")
                            }
                        }
                    }
                }
                if !sync.conflicts.isEmpty {
                    Section("两端都已修改（\(sync.conflicts.count) 项）") {
                        ForEach(sync.conflicts) { conflict in
                            let matchedPhoto = conflict.local.item > 0
                                ? store.remote.first(where: { $0.id == conflict.local.item })
                                : nil
                            VStack(alignment: .leading, spacing: 10) {
                                HStack(alignment: .top, spacing: 10) {
                                    if let matchedPhoto {
                                        GalleryImage(item: GalleryItem(local: nil, remote: matchedPhoto))
                                            .frame(width: 46, height: 46)
                                            .clipShape(.rect(cornerRadius: 8))
                                    }
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(conflict.title).font(.subheadline.weight(.semibold))
                                        Text("本机：" + PhotoSync.Conflict.summary(for: conflict.local))
                                            .font(.caption).foregroundStyle(.secondary)
                                        Text("NAS：" + PhotoSync.Conflict.summary(for: conflict.server))
                                            .font(.caption).foregroundStyle(.teal)
                                    }
                                }
                                HStack(spacing: 10) {
                                    if api.session.role != "viewer" {
                                        Button("保留本机") { sync.resolve(conflict, useLocal: true) }
                                    }
                                    Button("采用 NAS") { sync.resolve(conflict, useLocal: false) }
                                }.buttonStyle(.bordered).disabled(sync.running)
                            }
                            .padding(.vertical, 4)
                        }
                        if sync.conflicts.count >= 2 {
                            HStack(spacing: 10) {
                                if api.session.role != "viewer" {
                                    Button("全部保留本机") { sync.resolveAll(useLocal: true) }
                                }
                                Button("全部采用 NAS") { sync.resolveAll(useLocal: false) }
                            }
                            .buttonStyle(.bordered)
                            .disabled(sync.running)
                        }
                    }
                }
                Section("同步范围") {
                    Label("NAS 收藏、相册分区与置顶排序", systemImage: "heart")
                    Label("照片调整参数", systemImage: "slider.horizontal.3")
                    Label("最近浏览位置与视频播放进度", systemImage: "play.circle")
                    Label("已匹配原件的保留、忽略和待复核记录", systemImage: "checklist")
                    Text("仅同步 NAS 照片和能唯一匹配的本机原件。保留或忽略整组照片时，两端需完成同组分析。不会自动删除照片、修改系统相册收藏、同步私密相册或传输原件。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            } else { ConnectPrompt() }
        }
        .navigationTitle("跨设备同步")
        .galleryOLEDBackground()
        .fullScreenCover(item: $selection) { choice in GalleryViewer(selection: choice, moved: { _ in }) }
        .confirmationDialog("开启当前 NAS 账号的跨设备同步？", isPresented: $confirm, titleVisibility: .visible) {
            Button("开启同步") { sync.setEnabled(true) }
        } message: {
            Text("这些记录会保存到当前 NAS。两端都有更改时，可在这里选择保留哪个版本。")
        }
    }
}
