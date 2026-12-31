import Photos
import SwiftUI
import WidgetKit

@MainActor enum DailyCards {
    private static let routeFile = URL.applicationSupportDirectory.appending(path: "WidgetRoutes.json")
    private static let policyKey = "widget.photos.cachedPolicy"
    private static var generation = UUID()

    static var filter: WidgetFilter {
        let prefs = UserDefaults.standard
        return WidgetFilter(source: prefs.string(forKey: "widget.source") ?? "",
                            skipScreenshots: prefs.object(forKey: "widget.noScreenshots") as? Bool ?? true,
                            excluded: Set(prefs.stringArray(forKey: "widget.excluded") ?? []))
    }

    static func toggle(_ item: GalleryItem, scope: UUID?) {
        let keys = WidgetFilter.keys(item, scope: scope)
        var values = filter.excluded
        if values.isDisjoint(with: keys) { values.formUnion(keys) } else { values.subtract(keys) }
        let prefs = UserDefaults.standard
        prefs.set(Array(values), forKey: "widget.excluded")
        prefs.set(prefs.integer(forKey: "widget.photos.version") + 1, forKey: "widget.photos.version")
    }

    private static func routes() -> [WidgetFilter.Route] {
        guard let data = try? Data(contentsOf: routeFile) else { return [] }
        return (try? JSONDecoder().decode([WidgetFilter.Route].self, from: data)) ?? []
    }

    private static func localIDs(_ album: String) async -> Set<String>? {
        guard !album.isEmpty else { return nil }
        return await Task.detached {
            let permission = PHPhotoLibrary.authorizationStatus(for: .readWrite)
            guard permission == .authorized || permission == .limited, album.hasPrefix("album:"),
                  let group = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [String(album.dropFirst(6))],
                                                                     options: nil).firstObject,
                  group.assetCollectionSubtype != .smartAlbumAllHidden else { return [] }
            let result = PHAsset.fetchAssets(in: group, options: UploadModel.mediaFetchOptions(kind: .all, dateRange: .all))
            var ids = Set<String>()
            result.enumerateObjects { photo, _, _ in if !photo.isHidden { ids.insert(photo.localIdentifier) } }
            return ids
        }.value
    }

    static func resolve(_ url: URL, store: GalleryStore) async throws -> GalleryItem {
        let rules = filter
        guard UserDefaults.standard.bool(forKey: "widget.photos.enabled"),
              let route = routes().first(where: { $0.matches(url, filter: rules, scope: store.visibleScope) })
        else { throw GalleryError.access }
        let result: GalleryItem
        if let query = rules.query {
            guard let api = store.api, rules.scope == api.session.scope, !store.offline,
                  route.id.hasPrefix("n:"), let id = Int(route.id.dropFirst(2)) else { throw GalleryError.access }
            if let person = rules.person {
                let people: Discovery.People = try await api.get("people")
                guard people.people.contains(where: { !$0.isHidden && $0.id == person }) else { throw GalleryError.access }
            }
            guard let remote = try await api.items(GalleryPage(ids: [id], filter: query)).first,
                  store.visibleScope == route.scope, remote.id == id else { throw GalleryError.access }
            result = GalleryItem(local: nil, remote: remote)
        } else {
            guard store.canRead, route.id.hasPrefix("p:"),
                  let local = store.local.first(where: { $0.id == String(route.id.dropFirst(2)) }) else { throw GalleryError.access }
            let members = await localIDs(rules.source)
            guard members?.contains(local.id) != false,
                  PHPhotoLibrary.authorizationStatus(for: .readWrite) == store.status,
                  let asset = PHAsset.fetchAssets(withLocalIdentifiers: [local.id], options: nil).firstObject,
                  !asset.isHidden else { throw GalleryError.access }
            result = GalleryItem(local: local)
        }
        let current = filter
        guard route.matches(url, filter: current, scope: store.visibleScope),
              route.fingerprint == ReplicaState.digest(result.revision), UserDefaults.standard.bool(forKey: "widget.photos.enabled"),
              current.accepts(result, scope: store.visibleScope) else { throw GalleryError.access }
        return result
    }

    static func clearNAS() {
        guard filter.scope != nil else { return }
        generation = UUID()
        try? invalidate()
        reload()
    }

    private static func invalidate() throws {
        TransferSnapshot.defaults?.set(false, forKey: PhotoCard.enabledKey)
        UserDefaults.standard.removeObject(forKey: policyKey)
        try? FileManager.default.removeItem(at: routeFile)
        if let root = PhotoCard.root, FileManager.default.fileExists(atPath: root.path) {
            try PhotoCard.updating(root) { directory in try FileManager.default.removeItem(at: directory) }
        }
    }

    private static func transient(_ error: Error) -> Bool {
        if let url = error as? URLError {
            return [.networkConnectionLost, .notConnectedToInternet, .timedOut, .cannotConnectToHost,
                    .cannotFindHost, .dnsLookupFailed, .dataNotAllowed].contains(url.code)
        }
        if case GalleryError.unavailable(let status) = error { return status == 429 || (500..<600).contains(status) }
        return false
    }

    static func reload() {
        WidgetCenter.shared.reloadTimelines(ofKind: "LuminaHistory")
        WidgetCenter.shared.reloadTimelines(ofKind: "LuminaChoice")
    }

    static func update(_ store: GalleryStore, enabled: Bool) async throws {
        try Task.checkCancellation()
        let ticket = UUID()
        generation = ticket
        let rules = filter
        defer { reload() }
        let mayReuse = enabled && TransferSnapshot.defaults?.bool(forKey: PhotoCard.enabledKey) == true &&
            rules.mayReuse(routes(), policy: UserDefaults.standard.string(forKey: policyKey), session: store.api?.session)
        if !mayReuse { try invalidate() }
        guard enabled else { return }
        if mayReuse && store.offline { return }
        do {
            try await render(store, ticket: ticket, rules: rules)
        } catch {
            guard generation == ticket, !Task.isCancelled else { return }
            if mayReuse && transient(error) && rules.mayReuse(routes(), policy: UserDefaults.standard.string(forKey: policyKey),
                                                             session: store.api?.session) { return }
            try invalidate()
            throw error
        }
    }

    private static func render(_ store: GalleryStore, ticket: UUID, rules: WidgetFilter) async throws {
        let scope = store.visibleScope
        let expected = store.api
        var widgetAPI = expected
        widgetAPI?.unlockCookie = nil
        let fm = FileManager.default
        guard let root = PhotoCard.root else { throw TransferError.unavailable }
        let candidates: [GalleryItem]
        let title: String
        let expires: Date?
        if rules.query != nil {
            guard let api = widgetAPI, scope == rules.scope, !store.offline,
                  api.session.expires > Date() else { throw GalleryError.access }
            if let person = rules.person {
                guard store.discovery.people.contains(where: { $0.id == "person\(person)" }) else { throw GalleryError.access }
            } else if let album = rules.album {
                guard store.albums.contains(where: { $0.id == "a\(album)" && !$0.locked }) else { throw GalleryError.access }
            }
            candidates = try await api.widgetPhotos(rules: rules)
            try Task.checkCancellation()
            title = rules.person == nil ? String(localized: "相册精选") : String(localized: "人物精选")
            expires = api.session.expires
        } else {
            guard store.canRead else { throw GalleryError.access }
            let members = await localIDs(rules.source)
            candidates = await Task.detached(priority: .utility) { [photos = store.local] in
                photos.compactMap { members?.contains($0.id) == false ? nil : GalleryItem(local: $0) }
            }.value
            title = members == nil ? String(localized: "随机精选") : String(localized: "相册精选")
            expires = nil
        }
        let generated = Date()
        let calendar = Calendar.current
        let picks = await Task.detached(priority: .utility) {
            let all = candidates.filter { rules.accepts($0, scope: scope) }
            let dates = Dictionary(grouping: all) {
                calendar.component(.month, from: $0.date) * 100 + calendar.component(.day, from: $0.date)
            }
            var output = [(Date, GalleryItem, Bool)]()
            let examples = all.shuffled()
            for i in 0..<PhotoCard.previewDays {
                guard let date = calendar.date(byAdding: .day, value: i, to: generated) else { continue }
                let key = calendar.component(.month, from: date) * 100 + calendar.component(.day, from: date)
                let pastYears = (dates[key] ?? []).filter {
                    calendar.component(.year, from: $0.date) < calendar.component(.year, from: date)
                }.shuffled()
                for item in pastYears.prefix(4) {
                    output.append((date, item, true))
                }
                if !examples.isEmpty {
                    let firstIdx = (i * 2) % examples.count
                    output.append((date, examples[firstIdx], false))
                    if examples.count > 1 {
                        let secondIdx = (i * 2 + 1) % examples.count
                        if secondIdx != firstIdx {
                            output.append((date, examples[secondIdx], false))
                        }
                    }
                }
            }
            return output
        }.value
        var cards = [Bool: [PhotoCard]]()
        var registry = routes().filter { $0.source == rules.source && $0.expires > Date() }
        var rendered = [String: Data]()
        for (day, item, history) in picks {
            try Task.checkCancellation()
            guard ticket == generation, scope == store.visibleScope, expected?.matchesAccess(store.api) != false else { return }
            if let expires, calendar.startOfDay(for: day) >= expires { continue }
            if rendered[item.id] == nil {
                let image: UIImage?
                if let p = item.local { image = await PhoneMedia.image(id: p.id, large: false, cover: true) }
                else if let api = widgetAPI, let remote = item.remote {
                    let (data, allowed) = try await api.thumbnailData(remote, large: true)
                    guard allowed, expected?.matchesAccess(store.api) == true else { continue }
                    image = UIImage(data: data)
                } else { continue }
                guard let image, let thumb = await image.byPreparingThumbnail(ofSize: CGSize(width: 600, height: 600)),
                      let jpeg = thumb.jpegData(compressionQuality: 0.78) else { continue }
                rendered[item.id] = jpeg
            }
            guard rendered[item.id] != nil else { continue }
            let label = history ? String(localized: "\(String(calendar.component(.year, from: item.date))) 年的今天") : title
            let routeExpiry = PhotoCard.deadline(generated: generated, day: day, history: history,
                                                sessionExpires: expires, calendar: calendar)
            guard routeExpiry > Date() else { continue }
            let route = WidgetFilter.Route(token: UUID(), id: item.id, scope: item.remote == nil ? nil : scope,
                                          source: rules.source, expires: routeExpiry,
                                          fingerprint: ReplicaState.digest(item.revision))
            registry.append(route)
            let blobName = ReplicaState.digest(ticket.uuidString + item.id) + ".jpg"
            cards[history, default: []].append(PhotoCard(day: day, title: label, data: Data(), imageFile: blobName,
                                                        token: route.token, routeExpiry: route.expires))
        }
        try Task.checkCancellation()
        guard ticket == generation, scope == store.visibleScope, expected?.matchesAccess(store.api) != false,
              UserDefaults.standard.bool(forKey: "widget.photos.enabled"), rules.cachePolicy == filter.cachePolicy else { return }
        if let expires, expires <= Date() || expires != store.api?.session.expires { throw GalleryError.access }
        guard !cards.isEmpty else { throw GalleryError.emptyCollection }
        TransferSnapshot.defaults?.set(false, forKey: PhotoCard.enabledKey)
        try fm.createDirectory(at: URL.applicationSupportDirectory, withIntermediateDirectories: true)
        var routeURL = routeFile
        try JSONEncoder().encode(Array(registry.suffix(224))).write(to: routeURL, options: [.atomic, .completeFileProtection])
        var routeFlags = URLResourceValues()
        routeFlags.isExcludedFromBackup = true
        try? routeURL.setResourceValues(routeFlags)
        try PhotoCard.updating(root) { directory in
            if fm.fileExists(atPath: directory.path) { try fm.removeItem(at: directory) }
            let blobDir = directory.appending(path: "blobs", directoryHint: .isDirectory)
            try fm.createDirectory(at: blobDir, withIntermediateDirectories: true)
            var dir = directory
            var flags = URLResourceValues()
            flags.isExcludedFromBackup = true
            try dir.setResourceValues(flags)
            for (itemID, jpeg) in rendered {
                let blobName = ReplicaState.digest(ticket.uuidString + itemID) + ".jpg"
                try jpeg.write(to: blobDir.appending(path: blobName),
                               options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            }
            for (key, batch) in cards {
                try PropertyListEncoder().encode(batch).write(to: directory.appending(path: key ? "history" : "random"),
                                                            options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            }
        }
        UserDefaults.standard.set(rules.cachePolicy, forKey: policyKey)
        TransferSnapshot.defaults?.set(0, forKey: PhotoCard.cycleKey(true))
        TransferSnapshot.defaults?.set(0, forKey: PhotoCard.cycleKey(false))
        TransferSnapshot.defaults?.set(true, forKey: PhotoCard.enabledKey)
    }
}

struct WidgetExclusion: View {
    @Environment(GalleryStore.self) private var store
    @AppStorage("widget.photos.version") private var version = 0
    let item: GalleryItem
    var body: some View {
        let _ = version
        let keys = WidgetFilter.keys(item, scope: store.visibleScope)
        let excluded = !DailyCards.filter.excluded.isDisjoint(with: keys)
        Button(excluded ? "允许小组件展示" : "从小组件排除", systemImage: excluded ? "eye" : "eye.slash") {
            DailyCards.toggle(item, scope: store.visibleScope)
        }
    }
}

struct PhotoWidgetSettings: View {
    @AppStorage("widget.photos.enabled") private var enabled = false
    @AppStorage("widget.photos.version") private var version = 0
    @AppStorage("widget.source") private var source = ""
    @AppStorage("widget.noScreenshots") private var screenshots = true
    @Environment(GalleryStore.self) private var store
    @State private var resetting = false
    private var options: [(String, String)] {
        var result = [("", "本机图库")]
        result += store.localAlbums.compactMap { link in
            link.localID.map { ("album:" + $0, "相册 · " + link.title) }
        }
        if let scope = store.visibleScope {
            result += store.albums.filter { !$0.locked }.compactMap { link in
                link.filter["albumId"].map { ("nasAlbum:\(scope.uuidString):\($0)", "NAS 相册 · " + link.title) }
            }
            result += store.discovery.people.compactMap { link in
                link.filter["personId"].map { ("person:\(scope.uuidString):\($0)", "人物 · " + link.title) }
            }
        }
        if !result.contains(where: { $0.0 == source }) { result.append((source, "来源暂不可用")) }
        return result
    }

    var body: some View {
        Section {
            Toggle("桌面照片小组件", isOn: $enabled).disabled(!store.canRead && store.api == nil && !enabled)
            if enabled {
                Picker("选片范围", selection: $source) {
                    ForEach(options, id: \.0) { pair in Text(pair.1).tag(pair.0) }
                }
                Toggle("排除截图", isOn: $screenshots)
                Button("重新挑选照片") { version += 1 }
                if !DailyCards.filter.excluded.isEmpty {
                    Button("清空小组件排除名单") { resetting = true }
                }
            }
            if let error = store.widgetIssue { Text(error).font(.footnote) }
        } header: {
            Text("往年今日与随机精选")
        } footer: {
            Text("在照片详情的「更多」中可单独排除照片。启用后会生成未来七天的桌面缩略图，选择 NAS 相册或人物时会从当前 NAS 读取。点击小组件可打开照片。关闭后清除共享缩略图，系统刷新可能延迟。")
        }
        .onChange(of: source) { _, _ in version += 1 }
        .onChange(of: screenshots) { _, _ in version += 1 }
        .confirmationDialog("允许小组件重新展示所有曾单独排除的照片？", isPresented: $resetting, titleVisibility: .visible) {
            Button("清空名单", role: .destructive) {
                UserDefaults.standard.removeObject(forKey: "widget.excluded")
                version += 1
            }
        }
    }
}

struct WidgetNavigation: ViewModifier {
    let store: GalleryStore
    let enabled: Bool
    let version: Int
    @Environment(\.scenePhase) private var scene
    @State private var previewDay = Calendar.current.startOfDay(for: Date())
    @State private var incoming: URL?
    @State private var selection: ViewerSelection?
    @State private var missing = false
    private var sourceRevision: String {
        guard enabled, DailyCards.filter.scope != nil else { return "" }
        return "\(store.api?.unlockEpoch.uuidString ?? "")-\(store.discovery.people.count)-\(store.albums.count)-\(store.loadingRemote)-\(store.offline)-\(store.api?.session.expires.timeIntervalSince1970 ?? 0)"
    }
    func body(content: Content) -> some View {
        content
            .onOpenURL { url in
                if url == PhotoCard.settingsURL {
                    incoming = nil
                    store.backupPage = nil
                    store.selectTab(.account)
                } else if url.scheme == "luminagallery", url.host == "card" { incoming = url }
            }
            .task(id: "\(incoming?.absoluteString ?? "")-\(store.localReady)") {
                guard store.localReady, let url = incoming else { return }
                do {
                    let item = try await DailyCards.resolve(url, store: store)
                    try Task.checkCancellation()
                    selection = ViewerSelection(id: item.id, items: [item], index: 0)
                } catch {
                    guard !Task.isCancelled else { return }
                    missing = true
                }
                incoming = nil
            }
            .fullScreenCover(item: $selection) { choice in GalleryViewer(selection: choice, moved: { _ in }) }
            .onChange(of: store.visibleScope) { _, _ in selection = nil }
            .onChange(of: store.status) { _, _ in selection = nil }
            .alert("照片暂时无法打开", isPresented: $missing) {
                Button("知道了", role: .cancel) {}
            } message: { Text("照片可能已移除、被排除或不再可见。请在「我的」更新小组件。") }
            .onChange(of: scene) { _, phase in
                // A suspended app may resume days later with an unchanged photo library.
                if enabled && phase == .active { previewDay = Calendar.current.startOfDay(for: Date()) }
            }
            .task(id: "\(enabled)-\(version)-\(previewDay.timeIntervalSinceReferenceDate)-\(store.localReady)-\(store.localGeneration)-\(store.canRead)-\(store.visibleScope?.uuidString ?? "")-\(sourceRevision)") {
                guard store.localReady || !enabled else { return }
                if enabled && DailyCards.filter.scope != nil && store.loadingRemote { return }
                do {
                    try await DailyCards.update(store, enabled: enabled)
                    if !Task.isCancelled { store.widgetIssue = nil }
                } catch GalleryError.emptyCollection { store.widgetIssue = "所选范围内没有可展示的照片。" }
                catch GalleryError.access { if !Task.isCancelled { store.widgetIssue = "选片来源暂不可用，请检查照片权限或 NAS 账号。" } }
                catch { if !Task.isCancelled { store.widgetIssue = "无法更新照片组件，请检查 App Group 签名和照片权限。" } }
            }
    }
}
